/**
 * GAS_Code.gs [v1.7]
 * Google Apps Script Web App & Spreadsheet Menu implementation for Kakeibo App.
 * - Web App (doPost/doGet): Ultra-fast execution with concurrency lock, flush & duplicate prevention.
 * - Spreadsheet Menu (onOpen): One-click transfer from "📥明細候補" to "支出記録" & cleanup.
 */

const RECORD_SHEET_NAME = "支出記録";
const MASTER_SHEET_NAME = "マスター";
const CANDIDATE_SHEET_NAME = "📥明細候補";
const NEGATIVE_SETTLED_CATEGORIES = ["泰雅財布入金"];
const SETTLED_ONLY_CATEGORIES = ["泰雅精算ログ"];

/**
 * スプレッドシートを開いたときにカスタムメニューを追加
 */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("📋 家計簿ツール")
    .addItem("✅ チェック行を支出記録へ転記", "transferCheckedCandidates")
    .addItem("🧹 転記済・除外行をクリア", "clearProcessedCandidates")
    .addSeparator()
    .addItem("✨ 店舗表記ゆれ一括クレンジング", "runDataCleansing")
    .addToUi();
}

function doOptions(e) {
  return generateResponse({ status: "success", message: "CORS setup complete" });
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  const hasLock = lock.tryLock(10000);

  if (!hasLock) {
    return generateResponse({
      status: "error",
      message: "サーバーが混雑しています。数秒後に自動再試行されます。"
    });
  }

  try {
    if (!e || !e.postData || !e.postData.contents) {
      return generateResponse({ status: "error", message: "No data provided" });
    }

    const payload = JSON.parse(e.postData.contents);

    if (!Array.isArray(payload) || payload.length !== 8) {
      return generateResponse({ status: "error", message: "Invalid payload format. Expected array of length 8." });
    }

    const requestId = String(payload[0] || "").trim();
    const cache = CacheService.getScriptCache();

    // 1. 重複防止チェック①: リクエストIDが直近10分以内に処理済みか確認
    if (requestId) {
      const cached = cache.get("kakeibo_req_" + requestId);
      if (cached) {
        console.log("Duplicate request ignored by cache key: " + requestId);
        return generateResponse({
          status: "success",
          message: "重複リクエストを検知しました。すでに安全に登録されています。"
        });
      }
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(RECORD_SHEET_NAME);
    if (!sheet) {
      return generateResponse({ status: "error", message: `Sheet '${RECORD_SHEET_NAME}' not found.` });
    }

    // 2. 超高速最終行取得（B列の最下部から上方向に本当の最終行を探索）
    const lastRow = getActualLastRow_(sheet);

    // 3. 重複防止チェック②: 直前行と全く同じデータの連続追加を検知
    if (lastRow > 1) {
      const prevValues = sheet.getRange(lastRow, 2, 1, 6).getValues()[0];
      const newValues = payload.slice(1, 7);

      const prevDateStr = formatDateCell_(prevValues[0]);
      const newDateStr = String(newValues[0] || "").trim();

      const isSameDate = prevDateStr === newDateStr;
      const isSameYasutaka = String(prevValues[1]) === String(newValues[1]);
      const isSameSaki = String(prevValues[2]) === String(newValues[2]);
      const isSameCategory = String(prevValues[3] || "").trim() === String(newValues[3] || "").trim();
      const isSameStore = String(prevValues[4] || "").trim() === String(newValues[4] || "").trim();
      const isSameMemo = String(prevValues[5] || "").trim() === String(newValues[5] || "").trim();

      if (isSameDate && isSameYasutaka && isSameSaki && isSameCategory && isSameStore && isSameMemo) {
        if (requestId) {
          cache.put("kakeibo_req_" + requestId, "done", 600);
        }
        console.log("Duplicate content ignored for row: " + lastRow);
        return generateResponse({
          status: "success",
          message: "直前と全く同一のデータが既に登録されているため、二重登録を防止しました。"
        });
      }
    }

    const newRow = lastRow + 1;

    if (newRow > sheet.getMaxRows()) {
      sheet.insertRowAfter(sheet.getMaxRows());
    }

    // 4. データ書き込み（B〜G列）
    sheet.getRange(newRow, 2, 1, 6).setValues([payload.slice(1, 7)]);

    // 5. 精算フラグ（I列）: フロントエンド判定値またはカテゴリ名で判定
    const categoryName = String(payload[4] || "").trim();
    const isSettled =
      Boolean(payload[7]) ||
      NEGATIVE_SETTLED_CATEGORIES.includes(categoryName) ||
      SETTLED_ONLY_CATEGORIES.includes(categoryName);
    sheet.getRange(newRow, 9).setValue(isSettled);

    // 6. 成功リクエストIDをキャッシュに記録（10分間保持）
    if (requestId) {
      cache.put("kakeibo_req_" + requestId, "done", 600);
    }

    // 7. 新規カテゴリや店舗がマスターシートに未登録の場合のみ末尾にピンポイント追記
    const storeName = String(payload[5] || "").trim();
    registerToMasterIfNeeded_(ss, categoryName ? [categoryName] : [], storeName ? [storeName] : []);

    // 8. ロック解放前にスプレッドシートへの変更を確実に物理反映
    SpreadsheetApp.flush();

    return generateResponse({
      status: "success",
      message: "Row appended successfully!"
    });
  } catch (error) {
    return generateResponse({ status: "error", message: error.toString() });
  } finally {
    lock.releaseLock();
  }
}

function generateResponse(responseObject) {
  const jsonResponse = ContentService.createTextOutput(JSON.stringify(responseObject));
  jsonResponse.setMimeType(ContentService.MimeType.JSON);
  return jsonResponse;
}

function doGet(e) {
  try {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MASTER_SHEET_NAME);
    if (!sheet) {
      return generateResponse({ status: "error", message: `Sheet '${MASTER_SHEET_NAME}' not found.` });
    }

    const data = sheet.getDataRange().getValues();
    if (data.length <= 1) {
      return generateResponse({ categories: [], stores: [] });
    }

    const categories = new Set();
    const stores = new Set();

    for (let i = 1; i < data.length; i++) {
      const cat = data[i][0];
      const store = data[i][1];

      if (cat !== undefined && cat !== null && String(cat).trim() !== "") {
        categories.add(String(cat).trim());
      }
      if (store !== undefined && store !== null && String(store).trim() !== "") {
        stores.add(String(store).trim());
      }
    }

    return generateResponse({
      categories: Array.from(categories),
      stores: Array.from(stores)
    });
  } catch (error) {
    return generateResponse({ status: "error", message: error.toString() });
  }
}

/**
 * 「📥明細候補」シートで取込チェック(A列=TRUE)が入った未転記行を「支出記録」シートへ一括転記
 */
function transferCheckedCandidates() {
  const ui = SpreadsheetApp.getUi();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const candidateSheet = ss.getSheetByName(CANDIDATE_SHEET_NAME);
  const recordSheet = ss.getSheetByName(RECORD_SHEET_NAME);

  if (!candidateSheet) {
    ui.alert(`シート「${CANDIDATE_SHEET_NAME}」が見つかりません。`);
    return;
  }
  if (!recordSheet) {
    ui.alert(`シート「${RECORD_SHEET_NAME}」が見つかりません。`);
    return;
  }

  const lastCandidateRow = candidateSheet.getLastRow();
  if (lastCandidateRow <= 1) {
    ui.alert("「📥明細候補」にデータがありません。");
    return;
  }

  const candidateData = candidateSheet.getRange(2, 1, lastCandidateRow - 1, 10).getValues();
  const targets = [];
  const validationErrors = [];

  for (let i = 0; i < candidateData.length; i++) {
    const row = candidateData[i];
    const rowNum = i + 2;
    const isChecked = row[0] === true;
    const status = String(row[1] || "").trim();

    if (!isChecked || status === "転記済") {
      continue;
    }

    const dateStr = formatDateCell_(row[2]);
    const rawAmount = row[3];
    const amount = typeof rawAmount === "number" ? rawAmount : Number(String(rawAmount || "").replace(/[,¥￥\s]/g, ""));
    const category = String(row[4] || "").trim();
    const store = String(row[5] || "").trim();
    const memo = String(row[6] || "").trim();

    if (!dateStr) {
      validationErrors.push(`${rowNum}行目: 日付が空です`);
      continue;
    }
    if (!Number.isFinite(amount) || amount === 0) {
      validationErrors.push(`${rowNum}行目: 金額が正しくありません`);
      continue;
    }
    if (!category) {
      validationErrors.push(`${rowNum}行目: カテゴリが未選択です`);
      continue;
    }

    const isNegativeCategory = NEGATIVE_SETTLED_CATEGORIES.includes(category);
    const isSettled = isNegativeCategory || SETTLED_ONLY_CATEGORIES.includes(category);
    const processedAmount = isNegativeCategory ? -Math.abs(amount) : amount;

    targets.push({
      dataIndex: i,
      rowNum: rowNum,
      recordRow: [dateStr, processedAmount, "", category, store, memo],
      amountForSum: processedAmount,
      category: category,
      store: store,
      isSettled: isSettled
    });
  }

  if (validationErrors.length > 0) {
    ui.alert(
      "入力不足のため転記を中断しました",
      "以下の行を修正してから再度実行してください：\n\n" + validationErrors.join("\n"),
      ui.ButtonSet.OK
    );
    return;
  }

  if (targets.length === 0) {
    ui.alert("転記対象（取込チェックON かつ 未転記）の行がありません。");
    return;
  }

  const totalAmount = targets.reduce((sum, item) => sum + item.amountForSum, 0);
  const confirm = ui.alert(
    "支出記録への転記確認",
    `選択された ${targets.length} 件（合計 ¥${totalAmount.toLocaleString()}）を「${RECORD_SHEET_NAME}」シートへ転記しますか？`,
    ui.ButtonSet.YES_NO
  );

  if (confirm !== ui.Button.YES) {
    return;
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    ui.alert("他の書き込み処理が実行中です。数秒後に再度お試しください。");
    return;
  }

  try {
    const lastRecordRow = getActualLastRow_(recordSheet);
    const startRow = lastRecordRow + 1;
    const endRow = startRow + targets.length - 1;

    if (endRow > recordSheet.getMaxRows()) {
      recordSheet.insertRowsAfter(recordSheet.getMaxRows(), endRow - recordSheet.getMaxRows());
    }

    const rowsToWrite = targets.map((t) => t.recordRow);
    const settledFlags = targets.map((t) => [t.isSettled]);

    // A列(ID)・H列(合計)のARRAYFORMULAおよびI列チェックボックスを壊さずピンポイント書き込み
    recordSheet.getRange(startRow, 2, rowsToWrite.length, 6).setValues(rowsToWrite);
    recordSheet.getRange(startRow, 9, settledFlags.length, 1).setValues(settledFlags);

    // 新規カテゴリ・購入先があればマスターシートへ自動追記
    registerToMasterIfNeeded_(
      ss,
      targets.map((t) => t.category),
      targets.map((t) => t.store)
    );

    // 候補シート側の転記済み行を更新（チェック解除＆ステータスを「転記済」に）
    const statusRange = candidateSheet.getRange(2, 1, candidateData.length, 2);
    const statusValues = statusRange.getValues();
    for (let j = 0; j < targets.length; j++) {
      const idx = targets[j].dataIndex;
      statusValues[idx][0] = false;
      statusValues[idx][1] = "転記済";
    }
    statusRange.setValues(statusValues);

    SpreadsheetApp.flush();

    ui.alert(
      "転記完了",
      `✅ ${targets.length} 件（合計 ¥${totalAmount.toLocaleString()}）を「${RECORD_SHEET_NAME}」の ${startRow}〜${endRow} 行目へ転記しました！`,
      ui.ButtonSet.OK
    );
  } catch (error) {
    ui.alert("転記エラー", "転記中にエラーが発生しました：\n" + error.toString(), ui.ButtonSet.OK);
  } finally {
    lock.releaseLock();
  }
}

/**
 * 「📥明細候補」シートからステータスが「転記済」または「除外」の行をクリアし、残りを上詰め
 * （行削除ではなく値の上書きで行うため、チェックボックス・入力規則・条件付き書式が崩れない）
 */
function clearProcessedCandidates() {
  const ui = SpreadsheetApp.getUi();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const candidateSheet = ss.getSheetByName(CANDIDATE_SHEET_NAME);

  if (!candidateSheet) {
    ui.alert(`シート「${CANDIDATE_SHEET_NAME}」が見つかりません。`);
    return;
  }

  const lastRow = candidateSheet.getLastRow();
  if (lastRow <= 1) {
    ui.alert("クリア対象の行がありません。");
    return;
  }

  const range = candidateSheet.getRange(2, 1, lastRow - 1, 10);
  const values = range.getValues();

  const remainingRows = [];
  let clearCount = 0;

  for (let i = 0; i < values.length; i++) {
    const row = values[i];
    const status = String(row[1] || "").trim();
    const hasContent =
      status !== "" ||
      row[2] !== "" ||
      row[3] !== "" ||
      String(row[8] || "").trim() !== "";

    if (!hasContent) {
      continue;
    }

    if (status === "転記済" || status === "除外") {
      clearCount++;
    } else {
      remainingRows.push(row);
    }
  }

  if (clearCount === 0) {
    ui.alert("ステータスが「転記済」または「除外」の行はありません。");
    return;
  }

  const confirm = ui.alert(
    "処理済み行のクリア確認",
    `「転記済」「除外」の ${clearCount} 件をクリアし、未転記の ${remainingRows.length} 件を上詰めしますか？`,
    ui.ButtonSet.YES_NO
  );

  if (confirm !== ui.Button.YES) {
    return;
  }

  const newValues = [];
  for (let k = 0; k < values.length; k++) {
    if (k < remainingRows.length) {
      newValues.push(remainingRows[k]);
    } else {
      newValues.push([false, "", "", "", "", "", "", "", "", ""]);
    }
  }

  range.setValues(newValues);
  SpreadsheetApp.flush();

  ui.alert(`🧹 ${clearCount} 件をクリアしました（残り ${remainingRows.length} 件）。`);
}

/**
 * 共通ヘルパー: B列の最下部から上方向に探索して本当の最終データ行を取得
 */
function getActualLastRow_(sheet) {
  try {
    const maxRows = sheet.getMaxRows();
    const bottomVal = sheet.getRange(maxRows, 2).getValue();
    if (bottomVal !== "") {
      return maxRows;
    }
    const upCell = sheet.getRange(maxRows, 2).getNextDataCell(SpreadsheetApp.Direction.UP);
    const detectedRow = upCell.getRow();
    if (detectedRow >= 2 && sheet.getRange(detectedRow, 2).getValue() !== "") {
      return detectedRow;
    }
    return 1;
  } catch (e) {
    return Math.max(1, sheet.getLastRow());
  }
}

/**
 * 共通ヘルパー: Date型または文字列の日付セルを YYYY-MM-DD 文字列へ正規化
 */
function formatDateCell_(val) {
  if (val instanceof Date) {
    return Utilities.formatDate(val, Session.getScriptTimeZone(), "yyyy-MM-dd");
  }
  return String(val || "").trim();
}

/**
 * 共通ヘルパー: 未登録のカテゴリ・購入先があれば「マスター」シート末尾にピンポイント追記
 */
function registerToMasterIfNeeded_(ss, categoriesToCheck, storesToCheck) {
  const masterSheet = ss.getSheetByName(MASTER_SHEET_NAME);
  if (!masterSheet) return;

  const uniqueNewCats = Array.from(new Set((categoriesToCheck || []).map((v) => String(v || "").trim()).filter(Boolean)));
  const uniqueNewStores = Array.from(new Set((storesToCheck || []).map((v) => String(v || "").trim()).filter(Boolean)));

  if (uniqueNewCats.length === 0 && uniqueNewStores.length === 0) return;

  const masterLastRow = masterSheet.getLastRow();
  const masterData = masterLastRow > 1 ? masterSheet.getRange(2, 1, masterLastRow - 1, 2).getValues() : [];

  let lastCatRow = 1;
  let lastStoreRow = 1;
  const existingCategories = new Set();
  const existingStores = new Set();

  for (let i = 0; i < masterData.length; i++) {
    const c = String(masterData[i][0] || "").trim();
    const s = String(masterData[i][1] || "").trim();
    if (c) {
      existingCategories.add(c);
      lastCatRow = i + 2;
    }
    if (s) {
      existingStores.add(s);
      lastStoreRow = i + 2;
    }
  }

  const catsToAppend = uniqueNewCats.filter((c) => !existingCategories.has(c)).map((c) => [c]);
  const storesToAppend = uniqueNewStores.filter((s) => !existingStores.has(s)).map((s) => [s]);

  if (catsToAppend.length > 0) {
    masterSheet.getRange(lastCatRow + 1, 1, catsToAppend.length, 1).setValues(catsToAppend);
  }
  if (storesToAppend.length > 0) {
    masterSheet.getRange(lastStoreRow + 1, 2, storesToAppend.length, 1).setValues(storesToAppend);
  }
}

/**
 * 店舗表記ゆれ一括クレンジング＆マスター重複整理用ユーティリティ関数
 * （必要な時にスプレッドシートメニューまたはGASエディタから手動実行可能）
 */
function runDataCleansing() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  const mapping = {
    "サーティーワン": "サーティワン アイスクリーム",
    "あおば": "食品館あおば",
    "コストコ": "コストコホールセール",
    "サミット": "サミットストア",
    "ダイソー": "DAISO",
    "フジスーパー": "FUJI",
    "ハマケイ": "やきとり本舗ハマケイ",
    "スリーエフ": "ローソン・スリーエフ",
    "市大病院": "横浜市立大学附属病院",
    "コーナン青果": "コーナン産直館"
  };

  const recordSheet = ss.getSheetByName(RECORD_SHEET_NAME);
  if (recordSheet) {
    const lastRow = recordSheet.getLastRow();
    if (lastRow > 1) {
      const range = recordSheet.getRange(2, 6, lastRow - 1, 1);
      const values = range.getValues();
      let isUpdated = false;

      for (let i = 0; i < values.length; i++) {
        const oldName = String(values[i][0] || "").trim();
        if (mapping[oldName]) {
          values[i][0] = mapping[oldName];
          isUpdated = true;
        }
      }
      if (isUpdated) {
        range.setValues(values);
      }
    }
  }

  const masterSheet = ss.getSheetByName(MASTER_SHEET_NAME);
  if (masterSheet) {
    const lastRowM = masterSheet.getLastRow();
    if (lastRowM > 1) {
      const rangeM = masterSheet.getRange(2, 2, lastRowM - 1, 1);
      const valuesM = rangeM.getValues();
      const uniqueStores = new Set();

      for (let j = 0; j < valuesM.length; j++) {
        let storeName = String(valuesM[j][0] || "").trim();
        if (!storeName) continue;
        if (mapping[storeName]) {
          storeName = mapping[storeName];
        }
        uniqueStores.add(storeName);
      }

      const cleanArray = Array.from(uniqueStores);
      const newValuesM = [];
      for (let k = 0; k < valuesM.length; k++) {
        newValuesM.push([k < cleanArray.length ? cleanArray[k] : ""]);
      }

      rangeM.setValues(newValuesM);
    }
  }

  const msg = "✨ データクレンジング（一括置換＆マスター重複整理）が完了しました！";
  console.log(msg);
  try {
    SpreadsheetApp.getUi().alert(msg);
  } catch (e) {
    // エディタから直接実行した場合はコンソール出力のみで正常終了
  }
}
