/**
 * contextUsageNotice —— 「上下文占用了不少，建议另起任务省 token」这条提醒的已读状态，
 * localStorage 持久化，按任务分别记账。
 *
 * 为什么需要它：圆环一直在算占用率，但只有颜色分级，用户得自己瞟那个小图标才知道该换任务了。
 * 这条提醒在占用超过阈值时出现一次，读过就不再打扰——同一个任务被反复提醒等于噪音，
 * 而提醒是为了让用户主动开新任务，不是让他关弹窗。
 *
 * 一次性语义：点过 X 就不再出。占用被压缩压回阈值以下后提醒自然消失，之后再涨回来也不再出
 * （已经告知过的事不该重复告知）。判断「已读」只看这条记录，不看占用率是否回弹。
 */

const STORAGE_KEY = 'contextUsageNotice.acknowledgedSessionIds';

type Subscriber = () => void;
const subscribers = new Set<Subscriber>();

/** localStorage 不可用(隐私模式/配额)时的进程内兜底：至少本次运行内关得掉。 */
let memoryAcknowledged = new Set<string>();

function notify(): void {
  subscribers.forEach((cb) => cb());
}

/**
 * 记账键。sessionId 理论上不会含分隔符，仍 encode 一道 —— 快照是逗号分隔的字符串
 * （见 getAcknowledgedContextUsageNotices），一旦 id 里出现逗号，两段边界就错位了。
 */
function noticeKey(sessionId: string): string {
  return encodeURIComponent(sessionId);
}

function readStored(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    // 坏数据(手改 / 旧 schema)按「没读过」处理，绝不因此抛错让首屏白屏。
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * 快照：已读的任务 id 集合。
 *
 * 返回稳定字符串而不是 Set —— useSyncExternalStore 会按引用比对快照，每次新建 Set
 * 会让它认为状态一直在变(无限重渲染)。调用方用 isContextUsageNoticeAcknowledged 判定。
 */
export function getAcknowledgedContextUsageNotices(): string {
  const ids = new Set([...readStored(), ...memoryAcknowledged]);
  return [...ids].sort().join(',');
}

/** 判定某任务的提醒是否已读(入参 = getAcknowledgedContextUsageNotices 的快照)。 */
export function isContextUsageNoticeAcknowledged(snapshot: string, sessionId: string): boolean {
  if (snapshot.length === 0) return false;
  return snapshot.split(',').includes(noticeKey(sessionId));
}

/** 标记该任务的提醒为已读(一次性，不再出现)。 */
export function acknowledgeContextUsageNotice(sessionId: string): void {
  // 三路合并：storage 里已有的 + 本运行内存兜底里的 + 本次新读的。少了中间那份，
  // localStorage 持续不可用时同一次运行第二次 acknowledge 会把第一次的内存记录整份覆盖。
  const next = new Set([...readStored(), ...memoryAcknowledged, noticeKey(sessionId)]);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...next]));
    // 写成功则 storage 是唯一真值源，不置内存态 —— 否则跨窗口清 key 后本窗口会
    // 因内存态永远判定已读(同 inheritedSubscriptionNotice 的既有教训)。
    memoryAcknowledged = new Set();
  } catch {
    memoryAcknowledged = next;
  }
  notify();
}

/** 订阅变化(useSyncExternalStore 形态)。返回 unsubscribe。 */
export function subscribeContextUsageNotice(cb: Subscriber): () => void {
  subscribers.add(cb);

  const storageHandler = (e: StorageEvent): void => {
    // key === null 是其它窗口 localStorage.clear()；storageArea 过滤掉 sessionStorage。
    if (e.storageArea !== localStorage) return;
    if (e.key !== null && e.key !== STORAGE_KEY) return;
    cb();
  };
  window.addEventListener('storage', storageHandler);

  return () => {
    subscribers.delete(cb);
    window.removeEventListener('storage', storageHandler);
  };
}

/** 测试用：清空本模块的进程内兜底状态。 */
export function resetContextUsageNoticeMemoryState(): void {
  memoryAcknowledged = new Set();
}
