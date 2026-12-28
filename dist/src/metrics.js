/** Turns what a capture observed into the numbers lowend reports. Pure functions, no browser needed. */
const COMMON_SECOND_LEVELS = new Set(['ac', 'co', 'com', 'edu', 'go', 'gob', 'gov', 'mil', 'ne', 'net', 'nic', 'or', 'org']);
const HOSTING_SUFFIXES = new Set([
    'amazonaws.com',
    'appspot.com',
    'azurewebsites.net',
    'blogspot.com',
    'cloudfront.net',
    'firebaseapp.com',
    'fly.dev',
    'github.io',
    'gitlab.io',
    'glitch.me',
    'herokuapp.com',
    'netlify.app',
    'onrender.com',
    'pages.dev',
    'r2.dev',
    'surge.sh',
    'vercel.app',
    'web.app',
    'workers.dev',
]);
/**
 * The registrable part of a host name: "www.bbc.co.uk" gives "bbc.co.uk".
 * This is an approximation of the Public Suffix List that covers country
 * second-level domains and the common hosting platforms.
 */
export function siteOf(hostname) {
    const host = hostname.toLowerCase().replace(/\.$/, '');
    if (host === 'localhost' || host.includes(':') || /^\d+(\.\d+){3}$/.test(host))
        return host;
    const labels = host.split('.');
    if (labels.length <= 2)
        return host;
    const lastTwo = labels.slice(-2).join('.');
    const [second, top] = labels.slice(-2);
    const isSuffix = HOSTING_SUFFIXES.has(lastTwo) || (top.length === 2 && COMMON_SECOND_LEVELS.has(second));
    return isSuffix ? labels.slice(-3).join('.') : lastTwo;
}
/** The registrable domain of an address; empty for anything that is not an http(s) address. */
function siteOfUrl(url) {
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? siteOf(parsed.hostname) : '';
    }
    catch {
        return '';
    }
}
/** True when the address is on another registrable domain than the page. That is not always another company. */
export function isThirdParty(url, pageUrl) {
    try {
        const resource = new URL(url);
        if (resource.protocol !== 'http:' && resource.protocol !== 'https:')
            return false;
        return siteOf(resource.hostname) !== siteOf(new URL(pageUrl).hostname);
    }
    catch {
        return false;
    }
}
/** True for an address that is fetched over the network. blob: and data: addresses are not. */
export function isNetworkUrl(url) {
    return /^https?:/i.test(url);
}
/** A task that holds the main thread for longer than this is a "long task". */
export const LONG_TASK_MS = 50;
/** How long the page must stay quiet before lowend calls it settled. */
export const QUIET_WINDOW_MS = 2000;
/** Long tasks may hold the main thread for this much in total during a quiet window. */
export const QUIET_BUDGET_MS = 50;
/** How far back "recent" reaches when lowend explains why a page was still busy. */
const RECENT_MS = 10_000;
/**
 * The moment the page goes quiet: the earliest time, at or after `fromMs`, from
 * which for `windowMs` no script is downloading and long tasks hold the main
 * thread for no more than the budget in total. Returns null when no such
 * window fits inside the observed time.
 *
 * This follows the idea of "Time to Interactive", with two changes: a script
 * that is still downloading counts as work to come (so a page waiting for one
 * big bundle is not called quiet), and a short task now and then does not keep
 * a page from ever settling. Other requests do not count: pages keep
 * connections open for analytics and live updates for as long as they are shown.
 */
export function quietAt(input) {
    const { fromMs, observedUntilMs, windowMs } = input;
    const budgetMs = input.budgetMs ?? QUIET_BUDGET_MS;
    const tasks = input.tasks.filter(([start, duration]) => start + duration > fromMs);
    const downloads = input.downloads
        .map(([start, end]) => [start, end ?? Infinity])
        .filter(([, end]) => end > fromMs);
    // Quiet can only begin at the start, or when a task or a download ends.
    const candidates = [fromMs, ...tasks.map(([start, duration]) => start + duration), ...downloads.map(([, end]) => end)]
        .filter((time) => Number.isFinite(time) && time >= fromMs)
        .sort((a, b) => a - b);
    for (const time of candidates) {
        // Later candidates have even less observed time after them.
        if (time + windowMs > observedUntilMs)
            return null;
        if (downloads.some(([start, end]) => start < time + windowMs && end > time))
            continue;
        if (tasks.some(([start, duration]) => start < time && start + duration > time))
            continue;
        let blocked = 0;
        for (const [start, duration] of tasks) {
            if (start >= time && start < time + windowMs)
                blocked += Math.max(0, duration - LONG_TASK_MS);
        }
        if (blocked <= budgetMs)
            return time;
    }
    return null;
}
/** True for the downloads that count for quietAt(): every script fetched over the network, and the page itself. */
function holdsThePageUp(request) {
    return (request.type === 'Script' || request.isPage) && isNetworkUrl(request.url);
}
/** When each of those downloads was under way: [start, end], end null if it never finished. */
export function blockingDownloads(requests) {
    return requests.filter(holdsThePageUp).map((request) => [request.startMs, request.endMs]);
}
/** Sum of each task's time beyond 50 ms, counting only the part between `fromMs` and `toMs`. */
export function blockedTime(tasks, fromMs, toMs) {
    let total = 0;
    for (const [start, duration] of tasks) {
        const overlap = Math.min(start + duration, toMs) - Math.max(start, fromMs);
        if (overlap > LONG_TASK_MS)
            total += overlap - LONG_TASK_MS;
    }
    return total;
}
/** Rounds what was seen of the `--ready` element and works out the wait after the scroll. */
export function readyMetrics(seen) {
    const whole = (value) => (value === null ? null : Math.round(value));
    const readyMs = whole(seen.readyMs);
    const scrolledMs = whole(seen.scrolledMs);
    return {
        selector: seen.selector,
        scrollTo: seen.scrollTo,
        matched: seen.matched,
        readyMs,
        scrolledMs,
        watchedUntilMs: Math.round(seen.watchedUntilMs),
        waitAfterScrollMs: readyMs === null || scrolledMs === null ? null : Math.max(0, readyMs - scrolledMs),
    };
}
export function computeMetrics(facts) {
    const { page, pageOffsetMs: offset, requests, pageUrl } = facts;
    const shift = (value) => value === null || value === undefined || value <= 0 ? null : value + offset;
    const firstPaintMs = page ? shift(page.fcp) : null;
    const visibleMs = page ? (shift(page.lcp) ?? firstPaintMs) : null;
    const tasks = page ? page.tasks.map(([start, duration]) => [start + offset, duration]) : [];
    // Looking from the main content on, not from the first paint: a page that shows a
    // placeholder, sits idle while it waits for data and only then does its work is not usable yet.
    const usableMs = visibleMs === null
        ? null
        : quietAt({
            fromMs: visibleMs,
            tasks,
            downloads: blockingDownloads(requests),
            observedUntilMs: facts.observedMs,
            windowMs: facts.quietWindowMs,
        });
    const stillBusy = visibleMs !== null && usableMs === null
        ? {
            openScripts: requests
                .filter((request) => holdsThePageUp(request) && request.endMs === null)
                .map((request) => request.url)
                .slice(0, 5),
            recentLongTasks: tasks.filter(([start, duration]) => start + duration > facts.observedMs - RECENT_MS).length,
        }
        : null;
    const blockedMs = firstPaintMs === null ? 0 : blockedTime(tasks, firstPaintMs, usableMs ?? facts.observedMs);
    // quietAt() returns the very number it was given for a download's end, so an exact comparison finds it.
    let settledBy = null;
    if (usableMs !== null && visibleMs !== null) {
        const download = usableMs > visibleMs ? requests.find((request) => holdsThePageUp(request) && request.endMs === usableMs) : undefined;
        if (usableMs <= visibleMs)
            settledBy = { kind: 'content', url: '' };
        else if (download)
            settledBy = { kind: download.isPage ? 'page' : 'script', url: download.url };
        else
            settledBy = { kind: 'task', url: '' };
    }
    const finished = requests.filter((request) => !request.failed);
    const scripts = finished.filter((request) => request.type === 'Script');
    const sum = (list, pick) => list.reduce((total, request) => total + pick(request), 0);
    const jsDecodedBytes = sum(scripts, (request) => request.decodedBytes);
    const thirdPartyJsBytes = sum(scripts.filter((request) => isThirdParty(request.url, pageUrl)), (request) => request.decodedBytes);
    const scriptCosts = Object.entries(page?.scripts ?? {})
        .map(([url, [ms, calls]]) => ({ url, ms, calls, thirdParty: isThirdParty(url, pageUrl) }))
        .sort((a, b) => b.ms - a.ms);
    const scriptMs = scriptCosts.reduce((total, script) => total + script.ms, 0);
    // Inline scripts have no address of their own; they belong to the page.
    const pageSite = siteOfUrl(pageUrl);
    const bySite = new Map();
    for (const script of scriptCosts) {
        const site = siteOfUrl(script.url) || pageSite;
        const entry = bySite.get(site) ?? { site, ms: 0, thirdParty: script.thirdParty };
        entry.ms += script.ms;
        bySite.set(site, entry);
    }
    const scriptSites = [...bySite.values()].sort((a, b) => b.ms - a.ms).slice(0, 8);
    const thirdPartyScriptMs = scriptCosts.filter((script) => script.thirdParty).reduce((total, script) => total + script.ms, 0);
    const largestRequests = [...finished]
        .sort((a, b) => b.transferBytes - a.transferBytes)
        .slice(0, 8)
        .map((request) => ({
        url: request.url,
        type: request.type,
        transferBytes: request.transferBytes,
        decodedBytes: request.decodedBytes,
        thirdParty: isThirdParty(request.url, pageUrl),
    }));
    // Whole milliseconds are as fine as these measurements get; the report should not suggest more.
    const whole = (value) => (value === null ? null : Math.round(value));
    const share = (value) => (value === null ? null : Math.round(value * 1000) / 1000);
    return {
        firstPaintMs: whole(firstPaintMs),
        visibleMs: whole(visibleMs),
        usableMs: whole(usableMs),
        settledBy,
        stillBusy,
        loadMs: whole(facts.loadEventMs),
        domContentLoadedMs: whole(facts.domContentLoadedMs),
        ttfbMs: whole(page ? shift(page.ttfb) : null),
        blockedMs: Math.round(blockedMs),
        longestTaskMs: Math.round(tasks.reduce((longest, [, duration]) => Math.max(longest, duration), 0)),
        longTaskCount: tasks.length,
        cls: Math.round((page?.cls ?? 0) * 1000) / 1000,
        requestCount: requests.length,
        failedRequests: requests.length - finished.length,
        transferBytes: sum(finished, (request) => request.transferBytes),
        jsTransferBytes: sum(scripts, (request) => request.transferBytes),
        jsDecodedBytes,
        thirdPartyJsShare: share(jsDecodedBytes > 0 ? thirdPartyJsBytes / jsDecodedBytes : null),
        imageTransferBytes: sum(finished.filter((request) => request.type === 'Image'), (request) => request.transferBytes),
        scriptMs: Math.round(scriptMs),
        thirdPartyScriptShare: share(scriptMs > 0 ? thirdPartyScriptMs / scriptMs : null),
        topScripts: scriptCosts.slice(0, 8).map((script) => ({ ...script, ms: Math.round(script.ms) })),
        scriptSites: scriptSites.map((site) => ({ ...site, ms: Math.round(site.ms) })),
        largestRequests,
        lcpElement: page?.lcpElement ?? '',
        lcpUrl: page?.lcpUrl ?? '',
        domNodes: page?.domNodes ?? 0,
        observedMs: Math.round(facts.observedMs),
        timedOut: facts.timedOut,
        ready: facts.ready ? readyMetrics(facts.ready) : null,
    };
}
