/**
 * Migration.gs
 * データクレンジング用スクリプト: 表記揺れの統一とマスターシートの重複排除
 */

function runDataCleansing() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  
  // --- 変換ルール（左が古い名前、右が新しい正式名称） ---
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

  // --- 1. 「支出記録」シートの過去データを一括置換 ---
  const recordSheet = ss.getSheetByName("支出記録");
  if (recordSheet) {
    const lastRow = recordSheet.getLastRow();
    if (lastRow > 1) {
      // 支出記録の「購入先」はF列（6列目）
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

  // --- 2. 「マスター」シートを一括置換 ＆ 重複整理 ---
  const masterSheet = ss.getSheetByName("マスター");
  if (masterSheet) {
    const lastRowM = masterSheet.getLastRow();
    if (lastRowM > 1) {
      // マスターの「購入先」はB列（2列目）
      const rangeM = masterSheet.getRange(2, 2, lastRowM - 1, 1);
      const valuesM = rangeM.getValues();
      const uniqueStores = new Set();

      for (let j = 0; j < valuesM.length; j++) {
        let storeName = String(valuesM[j][0] || "").trim();
        if (!storeName) continue;
        // 変換ルールにあれば新しい名前に置換
        if (mapping[storeName]) {
          storeName = mapping[storeName];
        }
        uniqueStores.add(storeName);
      }

      // 重複を除外して上から隙間なく詰め直す配列を作成（元の行数分を空白で埋める）
      const cleanArray = Array.from(uniqueStores);
      const newValuesM = [];
      for (let k = 0; k < valuesM.length; k++) {
        newValuesM.push([k < cleanArray.length ? cleanArray[k] : ""]);
      }

      rangeM.setValues(newValuesM);
    }
  }

  // 完了メッセージを表示（エディタ直接実行でもエラーにならないよう対応）
  const msg = "✨ データクレンジング（一括置換＆マスター重複整理）が完了しました！";
  console.log(msg);
  try {
    SpreadsheetApp.getUi().alert(msg);
  } catch (e) {
    // エディタから直接実行した場合はコンソール出力のみで正常終了
  }
}
