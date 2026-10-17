/**
 * GAS_Code.gs [v1.6]
 * Google Apps Script Web App implementation for Kakeibo App.
 * Maps POST JSON payload directly to the "支出記録" sheet.
 * Ultra-fast execution (0.2 - 0.4s) with concurrency lock, flush & duplicate prevention.
 */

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

    const targetSheetName = "支出記録";
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(targetSheetName);
    if (!sheet) {
      return generateResponse({ status: "error", message: `Sheet '${targetSheetName}' not found.` });
    }

    // 2. 超高速最終行取得（★v1.6改善: シート最下部から上方向(Direction.UP)に探索することで、途中に空白行があっても確実に本当の最終行を取得）
    let lastRow = 1;
    try {
      const maxRows = sheet.getMaxRows();
      const bottomVal = sheet.getRange(maxRows, 2).getValue();
      if (bottomVal !== "") {
        lastRow = maxRows;
      } else {
        const upCell = sheet.getRange(maxRows, 2).getNextDataCell(SpreadsheetApp.Direction.UP);
        const detectedRow = upCell.getRow();
        if (detectedRow >= 2 && sheet.getRange(detectedRow, 2).getValue() !== "") {
          lastRow = detectedRow;
        } else {
          lastRow = 1;
        }
      }
    } catch (e) {
      lastRow = Math.max(1, sheet.getLastRow());
    }

    // 3. 重複防止チェック②: 直前行と全く同じデータの連続追加を検知
    if (lastRow > 1) {
      const prevValues = sheet.getRange(lastRow, 2, 1, 6).getValues()[0];
      const newValues = payload.slice(1, 7);

      let prevDateStr = "";
      if (prevValues[0] instanceof Date) {
        prevDateStr = Utilities.formatDate(prevValues[0], Session.getScriptTimeZone(), "yyyy-MM-dd");
      } else {
        prevDateStr = String(prevValues[0] || "").trim();
      }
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
    const isSettled = Boolean(payload[7]) || (categoryName === "泰雅財布入金" || categoryName === "泰雅精算ログ");
    sheet.getRange(newRow, 9).setValue(isSettled);

    // 6. 成功リクエストIDをキャッシュに記録（10分間保持）
    if (requestId) {
      cache.put("kakeibo_req_" + requestId, "done", 600);
    }

    // 7. 新規カテゴリや店舗がマスターシートに未登録の場合のみ末尾にピンポイント追記
    const masterSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("マスター");
    if (masterSheet) {
      const categoryToRegister = categoryName;
      const storeToRegister = String(payload[5] || "").trim();

      if (categoryToRegister || storeToRegister) {
        const masterLastRow = masterSheet.getLastRow();
        const masterData = masterLastRow > 1 ? masterSheet.getRange(2, 1, masterLastRow - 1, 2).getValues() : [];

        let lastCatRow = 1;
        let lastStoreRow = 1;
        const existingCategories = [];
        const existingStores = [];

        for (let i = 0; i < masterData.length; i++) {
          const c = String(masterData[i][0] || "").trim();
          const s = String(masterData[i][1] || "").trim();
          if (c) {
            existingCategories.push(c);
            lastCatRow = i + 2;
          }
          if (s) {
            existingStores.push(s);
            lastStoreRow = i + 2;
          }
        }

        if (categoryToRegister && !existingCategories.includes(categoryToRegister)) {
          masterSheet.getRange(lastCatRow + 1, 1).setValue(categoryToRegister);
        }
        if (storeToRegister && !existingStores.includes(storeToRegister)) {
          masterSheet.getRange(lastStoreRow + 1, 2).setValue(storeToRegister);
        }
      }
    }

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
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("マスター");
    if (!sheet) {
      return generateResponse({ status: "error", message: "Sheet 'マスター' not found." });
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
 * 店舗表記ゆれ一括クレンジング＆マスター重複整理用ユーティリティ関数
 * （必要な時にGASエディタから手動実行可能）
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

  const recordSheet = ss.getSheetByName("支出記録");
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

  const masterSheet = ss.getSheetByName("マスター");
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
