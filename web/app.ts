// timeout は保存値ではなく、サーバーが「実行中のまま更新が途絶えた」と判定した表示用の状態です。
type EventStatus = "info" | "running" | "success" | "failed" | "blocked" | "timeout";

// MonitorEvent はAPIから受け取る1件分の監視イベントです。
type MonitorEvent = {
  id: string;
  eventKey?: string;
  sourceIp?: string;
  type: string;
  status: EventStatus;
  title: string;
  message?: string;
  agent?: string;
  model?: string;
  taskId?: string;
  costUsd?: number;
  tokens?: number;
  toolCalls?: number;
  toolDetails?: string[];
  createdAt: string;
  timedOut?: boolean;
};

// Snapshot は画面全体を描画するための集計済みレスポンスです。
type Snapshot = {
  generatedAt: string;
  summary: {
    totalEvents: number;
    runningTasks: number;
    timedOutTasks?: number;
    runningTimeoutMinutes?: number;
    failedEvents: number;
    openQuestions: number;
    totalCostUsd: number;
    totalTokens: number;
    totalToolCalls: number;
    lastEventMessage?: string;
  };
  events: MonitorEvent[];
};

type AuthConfig = {
  clientId: string;
  region: string;
};

declare global {
  interface Window {
    AGENT_MONITOR_AUTH?: AuthConfig;
  }
}

let currentFilter = "all";
let currentAgent = "codex";
let currentSnapshot: Snapshot | null = null;
let refreshTimer: number | undefined;
let timeoutMinutes = 0;

// byId はDOM取得失敗を早めに検知して、描画崩れの原因を追いやすくします。
const byId = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`missing #${id}`);
  return element as T;
};

// loadSnapshot はサーバーの最新状態を取得し、成功時だけ画面を更新します。
async function loadSnapshot(): Promise<void> {
  const response = await fetch(`/api/snapshot?agent=${encodeURIComponent(currentAgent)}`, {
    cache: "no-store",
    headers: authHeaders(),
  });
  if (response.status === 401 || response.status === 403) {
    expireSession("セッションの有効期限が切れました。もう一度ログインしてください。");
    return;
  }
  if (!response.ok) throw new Error(`snapshot failed: ${response.status}`);
  currentSnapshot = await response.json();
  render(currentSnapshot);
}

// refreshDashboard はポーリング中の通信失敗をブラウザの未処理例外にしないための薄いラッパーです。
async function refreshDashboard(): Promise<void> {
  try {
    await loadSnapshot();
  } catch (caught) {
    console.error(caught);
  }
}

// ensureAuthenticated はS3公開時だけカスタムログイン画面を表示します。
function ensureAuthenticated(): boolean {
  const config = window.AGENT_MONITOR_AUTH;
  if (!config) {
    showDashboard();
    byId<HTMLButtonElement>("logout").hidden = true;
    return true;
  }

  const idToken = sessionStorage.getItem("agentMonitorIdToken");
  if (idToken && !isJwtExpired(idToken)) {
    showDashboard();
    return true;
  }
  if (idToken) {
    clearSession();
    setLoginError("セッションの有効期限が切れました。もう一度ログインしてください。");
  }

  showLogin();
  return false;
}

// authHeaders はAPI Gateway Cognito AuthorizerへIDトークンを渡します。
function authHeaders(): HeadersInit {
  const idToken = sessionStorage.getItem("agentMonitorIdToken");
  return idToken ? { Authorization: `Bearer ${idToken}` } : {};
}

// login はCognitoの公開App Clientへ直接認証し、パスワードを保存せずJWTだけ保持します。
async function login(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  const config = window.AGENT_MONITOR_AUTH;
  if (!config) return;

  const username = byId<HTMLInputElement>("login-username").value.trim();
  const password = byId<HTMLInputElement>("login-password").value;
  const submit = byId<HTMLButtonElement>("login-submit");
  const error = byId("login-error");
  error.textContent = "";
  submit.disabled = true;

  try {
    const response = await fetch(`https://cognito-idp.${config.region}.amazonaws.com/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-amz-json-1.1",
        "X-Amz-Target": "AWSCognitoIdentityProviderService.InitiateAuth",
      },
      body: JSON.stringify({
        AuthFlow: "USER_PASSWORD_AUTH",
        ClientId: config.clientId,
        AuthParameters: {
          USERNAME: username,
          PASSWORD: password,
        },
      }),
    });
    const body = await response.json();
    if (!response.ok) {
      throw new Error(body.message || body.__type || "ログインに失敗しました。");
    }
    if (body.ChallengeName) {
      throw new Error("追加認証が必要です。Cognito側で初期パスワード変更を完了してください。");
    }
    const result = body.AuthenticationResult;
    if (!result?.IdToken) {
      throw new Error("IDトークンを取得できませんでした。");
    }
    sessionStorage.setItem("agentMonitorIdToken", result.IdToken);
    if (result.AccessToken) sessionStorage.setItem("agentMonitorAccessToken", result.AccessToken);
    if (result.RefreshToken) sessionStorage.setItem("agentMonitorRefreshToken", result.RefreshToken);
    byId<HTMLFormElement>("login-form").reset();
    showDashboard();
    startDashboard();
  } catch (caught) {
    error.textContent = caught instanceof Error ? caught.message : "ログインに失敗しました。";
  } finally {
    submit.disabled = false;
  }
}

// showLogin は未認証時にダッシュボードを隠してログイン画面だけを表示します。
function showLogin(): void {
  byId("login-screen").hidden = false;
  byId("app-frame").hidden = true;
}

// showDashboard は認証後にログイン画面を隠して監視画面を表示します。
function showDashboard(): void {
  byId("login-screen").hidden = true;
  byId("app-frame").hidden = false;
}

// logout はセッションを消し、画面内ログインへ戻します。
function logout(): void {
  const config = window.AGENT_MONITOR_AUTH;
  clearSession();
  if (!config) return;
  if (refreshTimer) window.clearInterval(refreshTimer);
  showLogin();
}

// clearSession は保存済みJWTをまとめて削除します。
function clearSession(): void {
  sessionStorage.removeItem("agentMonitorIdToken");
  sessionStorage.removeItem("agentMonitorAccessToken");
  sessionStorage.removeItem("agentMonitorRefreshToken");
}

// expireSession はAPI認証失敗時にポーリングを止め、ログイン画面へ戻します。
function expireSession(message: string): void {
  clearSession();
  if (refreshTimer) window.clearInterval(refreshTimer);
  showLogin();
  setLoginError(message);
}

// setLoginError はログイン画面が存在する場合だけエラーを表示します。
function setLoginError(message: string): void {
  const error = document.getElementById("login-error");
  if (error) error.textContent = message;
}

// isJwtExpired はCognito IDトークンのexpを見て期限切れを事前検知します。
function isJwtExpired(token: string): boolean {
  try {
    const payload = JSON.parse(decodeJwtPayload(token));
    const expiresAt = typeof payload.exp === "number" ? payload.exp * 1000 : 0;
    return expiresAt <= Date.now() + 30000;
  } catch {
    return true;
  }
}

// decodeJwtPayload はJWTのbase64urlペイロードをブラウザ標準APIで読める文字列へ戻します。
function decodeJwtPayload(token: string): string {
  const payload = token.split(".")[1] || "";
  const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
  return atob(padded);
}

// render は数値カード、セッション状態、タイムラインをまとめて更新します。
function render(snapshot: Snapshot): void {
  byId("metric-events").textContent = String(snapshot.summary.totalEvents);
  byId("metric-running").textContent = String(snapshot.summary.runningTasks);
  const timedOut = snapshot.summary.timedOutTasks ?? 0;
  byId("running-note").textContent = timedOut > 0 ? `進行中のタスク（タイムアウト ${timedOut}件）` : "進行中のタスク";
  timeoutMinutes = snapshot.summary.runningTimeoutMinutes ?? 0;
  byId("metric-failed").textContent = String(snapshot.summary.failedEvents);
  byId("metric-questions").textContent = String(snapshot.summary.openQuestions);
  byId("metric-cost").textContent = `$${snapshot.summary.totalCostUsd.toFixed(4)}`;
  byId("metric-tokens").textContent = snapshot.summary.totalTokens.toLocaleString();
  byId("metric-tools").textContent = snapshot.summary.totalToolCalls.toLocaleString();
  byId("last-message").textContent = snapshot.summary.lastEventMessage || "まだイベントはありません。";
  byId("last-updated").textContent = new Date(snapshot.generatedAt).toLocaleTimeString();
  byId("event-note").textContent = snapshot.summary.totalEvents === 1 ? "1件のシグナル" : `${snapshot.summary.totalEvents}件のシグナル`;

  const state = deriveSessionState(snapshot);
  byId("session-state").textContent = state.label;
  byId("health-dot").className = `health-dot ${state.className}`;

  renderEvents(snapshot.events);
}

// deriveSessionState は重要度の高い状態から順にサイドバー表示へ変換します。
function deriveSessionState(snapshot: Snapshot): { label: string; className: string } {
  if (snapshot.summary.failedEvents > 0 || snapshot.summary.openQuestions > 0) {
    return { label: "確認が必要", className: "alert" };
  }
  if (snapshot.summary.runningTasks > 0) {
    return { label: "実行中", className: "live" };
  }
  if (snapshot.summary.totalEvents > 0) {
    return { label: "安定", className: "stable" };
  }
  return { label: "待機中", className: "idle" };
}

// renderEvents は選択中フィルタを反映してタイムラインを再描画します。
function renderEvents(events: MonitorEvent[]): void {
  const container = byId("events");
  container.innerHTML = "";

  // 開始記録は保持しつつ、同じタスクの完了が届いた場合は現在の状態を併記します。
  const latest = new Map<string, EventStatus>();
  for (const event of events) {
    if (event.type === "task" && event.taskId) latest.set(`${event.agent || ""}:${event.taskId}`, event.status);
  }
  const displayStatus = (event: MonitorEvent): EventStatus => {
    if (event.timedOut) return "timeout";
    if (event.type !== "task" || event.status !== "running" || !event.taskId) return event.status;
    return latest.get(`${event.agent || ""}:${event.taskId}`) || event.status;
  };
  const filtered = [...events]
    .reverse()
    .filter((event) => currentFilter === "all" || displayStatus(event) === currentFilter);

  if (filtered.length === 0) {
    container.append(emptyState());
    return;
  }

  for (const event of filtered) {
    container.append(eventRow(event, displayStatus(event)));
  }
}

// emptyState はイベントがない場合もレイアウトを保つための表示です。
function emptyState(): HTMLElement {
  const element = document.createElement("p");
  element.className = "empty";
  element.textContent = "該当するイベントはありません。";
  return element;
}

// eventRow は1件のイベントを状態色付きの行として構築します。
function eventRow(event: MonitorEvent, displayStatus: EventStatus = event.status): HTMLElement {
  const article = document.createElement("article");
  article.className = `event ${displayStatus}`;

  const rail = document.createElement("div");
  rail.className = "event-rail";

  const body = document.createElement("div");
  body.className = "event-body";

  const head = document.createElement("div");
  head.className = "event-head";

  const title = document.createElement("h4");
  title.textContent = event.title;

  const badge = document.createElement("span");
  badge.className = "status-badge";
  badge.textContent = displayStatus === "timeout"
    ? "タイムアウト（強制終了）"
    : event.status === "running" && displayStatus !== "running"
      ? `${displayStatus === "success" ? "完了済み" : statusLabel(displayStatus)}（開始記録）`
      : statusLabel(event.status);
  if (displayStatus === "timeout") {
    badge.title = `${timeoutMinutes}分以上更新がないため、実行中から強制終了扱いにしました。保存データは変更していません。`;
  }

  head.append(title, badge);

  const meta = document.createElement("p");
  meta.className = "event-meta";
  meta.textContent = [
    eventTypeLabel(event.type),
    event.agent || "agent",
    new Date(event.createdAt).toLocaleString(),
  ].join(" / ");

  body.append(head, meta);
  const source = document.createElement("p");
  source.className = "event-meta";
  source.textContent = `送信元IP: ${event.sourceIp || "記録なし"}`;
  if (!event.sourceIp) source.title = "IP保存機能の導入前など、受信時にIPが保存されていない履歴です。過去のIPは復元できません。";
  body.append(source);
  if (event.message) {
    const message = document.createElement("p");
    message.className = "message";
    message.textContent = event.message;
    body.append(message);
  }
  body.append(eventUsage(event));
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "event-delete";
  remove.textContent = "削除";
  remove.setAttribute("aria-label", `${event.title}を削除`);
  remove.addEventListener("click", () => void deleteEvent(event, remove));
  body.append(remove);

  article.append(rail, body);
  return article;
}

// 削除確認後に対象1件だけを削除し、集計と履歴を再取得します。
async function deleteEvent(event: MonitorEvent, button: HTMLButtonElement): Promise<void> {
  if (!window.confirm(`「${event.title}」の履歴を削除しますか？削除すると元に戻せません。`)) return;
  button.disabled = true;
  const agent = currentAgent;
  try {
    const query = new URLSearchParams({ agent, eventKey: event.eventKey || event.id });
    const response = await fetch(`/api/events?${query}`, { method: "DELETE", headers: authHeaders() });
    if (response.status === 401) {
      expireSession("もう一度ログインしてください。");
      return;
    }
    if (!response.ok) throw new Error("履歴を削除できませんでした。時間をおいて再試行してください。");
    await refreshDashboard();
  } catch (error) {
    window.alert(error instanceof Error ? error.message : "履歴を削除できませんでした。");
  } finally {
    button.disabled = false;
  }
}

// eventUsage は履歴ごとの利用量とツール実行詳細を読みやすくまとめます。
function eventUsage(event: MonitorEvent): HTMLElement {
  const container = document.createElement("div");
  container.className = "event-usage";

  container.append(
    usageChip("モデル", event.model?.trim() || "未送信"),
    usageChip("コスト", `$${(event.costUsd ?? 0).toFixed(4)}`),
    usageChip("トークン", (event.tokens ?? 0).toLocaleString()),
    usageChip("ツール", (event.toolCalls ?? 0).toLocaleString()),
  );

  const toolDetails = normalizedToolDetails(event);
  if ((event.toolCalls ?? 0) > 0 || toolDetails.length > 0) {
    const details = document.createElement("details");
    details.className = "tool-details";

    const summary = document.createElement("summary");
    summary.textContent = "ツール詳細";
    details.append(summary);

    if (toolDetails.length === 0) {
      const empty = document.createElement("p");
      empty.textContent = "ツール名は未送信です。";
      details.append(empty);
    } else {
      const list = document.createElement("ul");
      for (const tool of toolDetails) {
        const item = document.createElement("li");
        item.textContent = tool;
        list.append(item);
      }
      details.append(list);
    }
    container.append(details);
  }

  return container;
}

// usageChip は数値を同じ見た目の小さな指標として返します。
function usageChip(label: string, value: string): HTMLElement {
  const chip = document.createElement("span");
  chip.className = "usage-chip";

  const labelElement = document.createElement("span");
  labelElement.textContent = label;

  const valueElement = document.createElement("strong");
  valueElement.textContent = value;

  chip.append(labelElement, valueElement);
  return chip;
}

// normalizedToolDetails はAPIの古い応答にも耐えるため、表示前に配列へ整えます。
function normalizedToolDetails(event: MonitorEvent): string[] {
  return (event.toolDetails || [])
    .map((tool) => tool.trim())
    .filter((tool, index, tools) => tool !== "" && tools.indexOf(tool) === index);
}

// statusLabel は保存値を画面表示用の日本語へ変換します。
function statusLabel(status: EventStatus): string {
  const labels: Record<EventStatus, string> = {
    info: "情報",
    running: "実行中",
    success: "成功",
    failed: "失敗",
    blocked: "停止中",
    timeout: "タイムアウト",
  };
  return labels[status] || status;
}

// eventTypeLabel はイベント種別を日本語表示へ変換します。
function eventTypeLabel(type: string): string {
  const labels: Record<string, string> = {
    task: "タスク",
    tool: "ツール",
    test: "テスト",
    question: "質問",
    error: "エラー",
  };
  return labels[type] || type;
}

// showHelp はカードの中で説明が切れないよう、共通の吹き出しを画面上に配置します。
function showHelp(target: HTMLElement): void {
  const tooltip = byId<HTMLDivElement>("tooltip-layer");
  const message = target.dataset.help;
  if (!message) return;

  tooltip.textContent = message;
  tooltip.hidden = false;

  const targetRect = target.getBoundingClientRect();
  const tooltipRect = tooltip.getBoundingClientRect();
  const margin = 16;
  const centeredLeft = targetRect.left + targetRect.width / 2 - tooltipRect.width / 2;
  const left = Math.min(Math.max(margin, centeredLeft), window.innerWidth - tooltipRect.width - margin);
  const belowTop = targetRect.bottom + 10;
  const aboveTop = targetRect.top - tooltipRect.height - 10;
  const top = belowTop + tooltipRect.height <= window.innerHeight - margin ? belowTop : Math.max(margin, aboveTop);

  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${top}px`;
}

// hideHelp はhover/focusが外れた時に説明を閉じます。
function hideHelp(): void {
  byId("tooltip-layer").hidden = true;
}

// 初心者向け説明はマウス操作とキーボード操作の両方で読めるようにします。
document.querySelectorAll<HTMLElement>("[data-help]").forEach((button) => {
  button.addEventListener("mouseenter", () => showHelp(button));
  button.addEventListener("focus", () => showHelp(button));
  button.addEventListener("mouseleave", hideHelp);
  button.addEventListener("blur", hideHelp);
});

window.addEventListener("scroll", hideHelp, { passive: true });
window.addEventListener("resize", hideHelp);

// フィルタ変更時は保存済みスナップショットを使い、再通信なしで表示だけ切り替えます。
document.querySelectorAll<HTMLButtonElement>(".filter").forEach((button) => {
  button.addEventListener("click", () => {
    currentFilter = button.dataset.filter || "all";
    document.querySelectorAll(".filter").forEach((item) => item.classList.remove("active"));
    button.classList.add("active");
    if (currentSnapshot) renderEvents(currentSnapshot.events);
  });
});

// agent切替はAWS側のCodex/Claude別DynamoDBテーブルを切り替える操作です。
document.querySelectorAll<HTMLButtonElement>(".agent-filter").forEach((button) => {
  button.addEventListener("click", () => {
    currentAgent = button.dataset.agent || "codex";
    document.querySelectorAll(".agent-filter").forEach((item) => item.classList.remove("active"));
    button.classList.add("active");
    void refreshDashboard();
  });
});

// 手動更新と自動更新の両方で同じ取得処理を使います。
byId<HTMLButtonElement>("refresh").addEventListener("click", () => {
  void refreshDashboard();
});

byId<HTMLButtonElement>("logout").addEventListener("click", logout);
byId<HTMLFormElement>("login-form").addEventListener("submit", (event) => {
  void login(event);
});

// startDashboard はログイン直後と初期表示で同じ監視ループを開始します。
function startDashboard(): void {
  if (refreshTimer) window.clearInterval(refreshTimer);
  void refreshDashboard();
  refreshTimer = window.setInterval(() => void refreshDashboard(), 5000);
}

if (ensureAuthenticated()) {
  startDashboard();
}

export {};
