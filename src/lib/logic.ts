export type ExpenseFormData = {
  date: string; // YYYY-MM-DD
  payer: "泰孝" | "沙紀";
  amount: number;
  category: string;
  store: string;
  memo: string;
};

export type Payload = [
  string,  // ID
  string,  // 日付
  number | string, // 泰孝立替
  number | string, // 沙紀立替
  string,  // カテゴリ
  string,  // 購入先
  string,  // 備考
  boolean  // 精算済
];

/**
 * Returns today's date formatted as YYYY-MM-DD in JST.
 */
export function getTodayJST(): string {
  const d = new Date();
  // Adjust to JST (UTC+9)
  const jstDate = new Date(d.getTime() + (d.getTimezoneOffset() + 540) * 60000);
  const year = jstDate.getFullYear();
  const month = String(jstDate.getMonth() + 1).padStart(2, "0");
  const day = String(jstDate.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// カテゴリのビジネスルール定義（将来カテゴリが増減した際もここだけで管理可能）
export const NEGATIVE_SETTLED_CATEGORIES = ["泰雅財布入金"]; // マイナス計上 ＆ 精算済にするカテゴリ
export const SETTLED_ONLY_CATEGORIES = ["泰雅精算ログ"];     // 精算済にするカテゴリ

/**
 * Generates a unique Request ID for idempotency.
 */
export function generateRequestId(date: string): string {
  const uniqueSuffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return `${date}-${uniqueSuffix}`;
}

/**
 * Validates and formats the payload according to business rules.
 * Accepts an optional existingRequestId so manual retries keep the same ID.
 */
export function formatPayload(data: ExpenseFormData, existingRequestId?: string): Payload {
  if (!data.amount || !data.category) {
    throw new Error("Amount and Category are required.");
  }

  const id = existingRequestId || generateRequestId(data.date);

  // Apply Business Logic
  let processedAmount = data.amount;
  let settled = false;

  if (NEGATIVE_SETTLED_CATEGORIES.includes(data.category)) {
    processedAmount = processedAmount * -1;
    settled = true;
  } else if (SETTLED_ONLY_CATEGORIES.includes(data.category)) {
    settled = true;
  } else {
    settled = false;
  }

  // Payer amounts
  const yasutakaPaid = data.payer === "泰孝" ? processedAmount : "";
  const sakiPaid = data.payer === "沙紀" ? processedAmount : "";

  return [
    id,
    data.date,
    yasutakaPaid,
    sakiPaid,
    data.category,
    data.store,
    data.memo,
    settled,
  ];
}

export const DRAFT_STORAGE_KEY = "kakeibo_expense_draft";
export const RECENT_HISTORY_KEY = "kakeibo_recent_history";

export type RecentExpenseItem = {
  id: string;
  date: string;
  payer: "泰孝" | "沙紀";
  amount: number;
  category: string;
  store: string;
  memo: string;
  submittedAt: string; // HH:mm
};

/**
 * Sends payload to GAS with timeout and fast retries.
 */
export async function sendExpenseWithRetry(
  url: string,
  payload: Payload,
  maxRetries = 2,
  onRetry?: (attempt: number, error: unknown) => void
): Promise<{ status: string; message: string }> {
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);

    try {
      const response = await fetch(url, {
        method: "POST",
        body: JSON.stringify(payload),
        headers: {
          "Content-Type": "application/json",
        },
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        let errDetail = `HTTPエラー (${response.status})`;
        try {
          const errJson = (await response.json()) as { message?: string };
          if (errJson?.message) errDetail = errJson.message;
        } catch {
          // ignore JSON parse error on non-200
        }
        throw new Error(errDetail);
      }

      const resData = (await response.json()) as { status: string; message: string };
      if (resData.status === "error") {
        throw new Error("GAS側エラー: " + (resData.message || "処理に失敗しました"));
      }

      return resData;
    } catch (err: unknown) {
      clearTimeout(timeoutId);
      lastError = err;
      if (attempt < maxRetries) {
        if (onRetry) {
          onRetry(attempt, err);
        }
        // 高速リトライ (500ms待機)
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }

  if (lastError instanceof Error) {
    if (lastError.name === "AbortError") {
      throw new Error("通信がタイムアウトしました。電波の良い場所で再送信をお試しください。");
    }
    throw lastError;
  }
  throw new Error("ネットワーク通信に失敗しました。電波の良い場所で再試行してください。");
}

