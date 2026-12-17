import { setTimeout as sleep } from 'node:timers/promises';
import { AuthorizationError, CLAIM_ORDERS_PATH, MAX_CLAIM_MARKETS_PER_BATCH, formatError, redact, type PredictionApi } from './api.ts';
import { INTERVAL_SECONDS, type PredictionConfig } from './config.ts';

const intervalMs = INTERVAL_SECONDS * 1000;
const orderDelayMs = 30_000;
const getMarketStart = (nowMs: number) => Math.floor(nowMs / intervalMs) * intervalMs;

type Log = (message: string, level?: 'info' | 'error') => void;

type RunStatistics = {
    orderAttempts: number;
    successfulOrders: number;
    failedOrderRequests: number;
    claimedMarketIds: Set<string>;
};

const createRunStatistics = (): RunStatistics => ({
    orderAttempts: 0,
    successfulOrders: 0,
    failedOrderRequests: 0,
    claimedMarketIds: new Set(),
});

export async function runCycle(config: PredictionConfig, slug: string, api: PredictionApi, signal: AbortSignal, log: Log, statistics: RunStatistics = createRunStatistics(), checkOrderWindow?: () => void): Promise<boolean> {
    let succeeded = true;
    const logStatistics = () => log(`累计统计：累计下单 ${statistics.successfulOrders} 笔，累计领取 ${statistics.claimedMarketIds.size} 个市场，累计下单失败 ${statistics.failedOrderRequests} 笔`);
    const onError = (phase: string, error: unknown, orderNumber?: number) => {
        if (signal.aborted) throw error;
        succeeded = false;
        if (orderNumber !== undefined) statistics.failedOrderRequests++;
        log(`${phase}失败：当前 slug=${slug}${orderNumber === undefined ? '' : `，第 ${orderNumber} 次下单`}；${redact(error instanceof Error ? error.message : String(error), config.authorization, config.email ?? '', config.password ?? '')}`, 'error');
        log(`报错日志：\n${redact(formatError(error), config.authorization, config.email ?? '', config.password ?? '')}`, 'error');
        if (orderNumber !== undefined) logStatistics();
        if (error instanceof AuthorizationError) throw error;
    };
    let orderNumber: number | undefined;
    log(`开始处理 ${slug}${config.dryRun ? '（dry-run）' : ''}`);
    try {
        const market = await api.getMarket(slug);
        signal.throwIfAborted();
        checkOrderWindow?.();
        // log(`marketId=${market.id} clobTokenIds=${JSON.stringify(market.clobTokenIds)}`);
        if (config.dryRun) {
            log(`计划 POST createSplitOrders ${JSON.stringify({ marketId: market.id, walletIds: [config.walletId], amount: config.amount, createStopOrder: true, stopPrice: config.stopPrice })}`);
        } else {
            orderNumber = ++statistics.orderAttempts;
            log(`正在下单：当前 slug=${slug}，第 ${orderNumber} 次下单，marketId=${market.id}，amount=${config.amount}，stopPrice=${config.stopPrice}`);
            await api.split(market.id, checkOrderWindow);
            statistics.successfulOrders++;
            log(`拆分订单创建成功：当前 slug=${slug}，第 ${orderNumber} 次下单，累计下单 ${statistics.successfulOrders} 笔`);
        }
    } catch (error) {
        onError(orderNumber === undefined ? '拆分下单' : '拆分订单创建', error, orderNumber);
    }

    // 下单失败也检查历史市场的领取；未配置续登凭证、403 或退出信号则停止。
    try {
        signal.throwIfAborted();
        const marketIds = await api.getClaimableMarketIds();
        signal.throwIfAborted();
        if (marketIds.length === 0) {
            log('暂无可领取市场');
        }
        for (let offset = 0; offset < marketIds.length; offset += MAX_CLAIM_MARKETS_PER_BATCH) {
            signal.throwIfAborted();
            const batch = marketIds.slice(offset, offset + MAX_CLAIM_MARKETS_PER_BATCH);
            if (config.dryRun) {
                log(`计划 POST ${CLAIM_ORDERS_PATH} ${JSON.stringify({ marketIds: batch, walletId: config.walletId })}`);
                continue;
            }
            const { submittedMarketIds, skipped } = await api.claim(batch);
            if (skipped.length > 0) log(`领取跳过 ${skipped.length} 个市场：${JSON.stringify(skipped)}`);
            if (submittedMarketIds.length > 0) {
                for (const marketId of submittedMarketIds) statistics.claimedMarketIds.add(marketId);
                log(`领取订单创建成功：${submittedMarketIds.length} 个市场`);
                logStatistics();
            }
        }
    } catch (error) {
        onError('领取', error);
    }
    return succeeded;
}

const systemClock = {
    now: () => Date.now(),
    wait: (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }),
};

/** 首轮买当前市场；开盘不足 30 秒或指定未来市场时等待。 */
export function getFirstRunAt(nowMs: number, firstTimestamp: number): number {
    const marketStart = Math.max(getMarketStart(nowMs), firstTimestamp * 1000);
    return Math.max(nowMs, marketStart + orderDelayMs);
}

const scheduledTime = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
});

export async function runBot(config: PredictionConfig, api: PredictionApi, signal: AbortSignal, log: Log, clock: { now: () => number; wait: (ms: number, signal: AbortSignal) => Promise<void> } = systemClock): Promise<void> {
    const statistics = createRunStatistics();
    let runAt = getFirstRunAt(clock.now(), config.firstTimestamp);
    while (!signal.aborted) {
        const delay = runAt - clock.now();
        if (delay > 0) {
            const nextSlug = `${config.slugPrefix}${getMarketStart(runAt) / 1000}`;
            log(`下次下单（北京时间）：${scheduledTime.format(runAt)}；slug=${nextSlug}；等待 ${Math.ceil(delay / 1000)} 秒`);
            await clock.wait(delay, signal);
        }
        signal.throwIfAborted();
        // 系统时钟回拨或提前唤醒时继续等待，不能提前下单。
        const now = clock.now();
        if (now < runAt) continue;
        const marketStart = getMarketStart(now);
        const missed = (marketStart - getMarketStart(runAt)) / intervalMs;
        if (missed > 0) {
            log(`定时任务唤醒延迟，跳过 ${missed} 个已错过的执行时点`);
        }
        const orderOpensAt = marketStart + orderDelayMs;
        if (now < orderOpensAt) {
            runAt = orderOpensAt;
            continue;
        }
        const marketEndsAt = marketStart + intervalMs;
        const slug = `${config.slugPrefix}${marketStart / 1000}`;
        const checkOrderWindow = () => {
            const sendAt = clock.now();
            if (sendAt < orderOpensAt || sendAt >= marketEndsAt) {
                throw new Error('当前时间不在目标市场的下单窗口，跳过下单');
            }
        };
        const succeeded = await runCycle(config, slug, api, signal, log, statistics, checkOrderWindow);
        if (config.once) {
            if (!succeeded) throw new Error('本轮存在失败，详见日志');
            return;
        }
        // 各轮串行，下一轮取尚未经过的开盘后 30 秒时点。
        const nextMarketStart = Math.max(marketEndsAt, Math.ceil((clock.now() - orderDelayMs) / intervalMs) * intervalMs);
        if (nextMarketStart > marketEndsAt) log(`本轮耗时过长，跳过 ${(nextMarketStart - marketEndsAt) / intervalMs} 个已错过的执行时点`);
        runAt = nextMarketStart + orderDelayMs;
    }
}
