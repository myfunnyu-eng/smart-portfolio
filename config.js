/* =====================================================================
 * 내 파이어베이스 설정  ← 이 파일만 직접 고칩니다.
 * 1) firebase: 파이어베이스 콘솔 → 프로젝트 설정(⚙️) → 일반 → 내 앱(웹) 의 firebaseConfig 값
 * 2) ownerEmail: 이 앱을 관리할 선생님 본인의 구글 이메일 (소문자). 비워 두어도 됩니다("").
 *    ※ 실제로 접근을 막는 것은 Firestore 보안 규칙입니다. 이 파일은 GitHub 에 공개되므로
 *      이메일이 보이는 것이 싫으면 "" 로 두세요.
 * ===================================================================== */
window.PF_CONFIG = {
  firebase: {
    apiKey: "AIzaSyBWSZGfc_5FRe7YLmxCrxVv9xq6L41MHcY",
    authDomain: "smart-portfolio-2026.firebaseapp.com",
    projectId: "smart-portfolio-2026",
    storageBucket: "smart-portfolio-2026.firebasestorage.app",
    messagingSenderId: "589530715430",
    appId: "1:589530715430:web:1df59c2a11556a2e999de7"
  },
  ownerEmail: "",
  // 칭찬밭 앱 (모둠 가져오기 — 읽기만 함)
  praiseFirebase: {
    apiKey: "AIzaSyCHeLvtGAl4d3kPawGjHZPZcF_kOFuTx2k",
    authDomain: "praise-class2.firebaseapp.com",
    projectId: "praise-class2",
    storageBucket: "praise-class2.firebasestorage.app",
    messagingSenderId: "11147176102",
    appId: "1:11147176102:web:36b48eb38a3ebdf6feac67"
  }
};
