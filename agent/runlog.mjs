/**
 * 一次 Agent 运行的事件日志：给 SSE 断线续传用。
 *
 * 为什么需要它：`EventSource` 断线会自动重连，并带上 `Last-Event-ID`。
 * 如果没有日志，重连后客户端要么收到重复事件（界面出现两条"步骤完成"），
 * 要么从头再跑一遍（重复花额度、重复出网）。两种都不可接受。
 *
 * 取舍：
 *   · **只在内存**。落盘会让"一次运行"变成需要清理的垃圾，而断线重连的时间窗只有几秒。
 *   · **有上限**。保留最近 maxRuns 次、每次 maxEvents 条；超出的直接丢最旧的。
 *     丢掉的事件重连时拿不到 —— 这是**有意的**：宁可少几条 trace，也不让内存无界增长。
 *   · 事件号从 1 开始且单调递增，`since(id)` 返回**大于** id 的部分。
 */

export function createRunLog({ maxRuns = 8, maxEvents = 400 } = {}) {
  /** @type {Map<string, {id:string, events:Array, done:boolean, next:number}>} */
  const runs = new Map();

  function open(runId) {
    if (runs.has(runId)) return runs.get(runId);
    const run = { id: runId, events: [], done: false, next: 1 };
    runs.set(runId, run);
    // 超上限就淘汰最旧的一次（Map 保持插入顺序）
    while (runs.size > maxRuns) {
      const oldest = runs.keys().next().value;
      runs.delete(oldest);
    }
    return run;
  }

  /** 追加一条事件，返回带 seq 的副本（写入 SSE 的 id 字段）。 */
  function append(runId, event) {
    const run = open(runId);
    const seq = run.next++;
    const item = { seq, ...event };
    run.events.push(item);
    if (run.events.length > maxEvents) run.events.splice(0, run.events.length - maxEvents);
    return item;
  }

  function close(runId) {
    const run = runs.get(runId);
    if (run) run.done = true;
  }

  /** 取 seq > lastId 的事件。lastId 为 0/空 = 全量。 */
  function since(runId, lastId = 0) {
    const run = runs.get(runId);
    if (!run) return null; // null = 没有这次运行（可能已被淘汰），调用方要如实告诉客户端
    const from = Number(lastId) || 0;
    return { events: run.events.filter((e) => e.seq > from), done: run.done };
  }

  return { open, append, close, since, get size() { return runs.size; } };
}
