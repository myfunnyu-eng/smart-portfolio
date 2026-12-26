/* =====================================================================
 * 스마트 수업 포트폴리오 - 파이어베이스 버전 (app.js)
 *  - 교사: 구글 로그인 (Firestore 보안 규칙에 적은 이메일만 읽기/쓰기)
 *  - 학생: QR 로 접속, 로그인 없이 제출/감상/칭찬 (보안 규칙이 허용한 범위만)
 *  - 저장 위치 (Firestore)
 *      pf_settings/main                 앱 설정 (교사만)
 *      pf_classes/{수업}                수업 정보
 *      pf_classes/{수업}/subs/{제출}    학생 제출물 (이름, 소감, 사진, 칭찬)
 *      pf_classes/{수업}/evals/{제출}   교사 평어 (교사만 — 학생 화면에는 절대 내려가지 않음)
 *      pf_classes/{수업}/pins/{제출}    학생 수정용 비밀번호(해시) — 학생 화면으로는 읽을 수 없음
 *      pf_classes/{수업}/roster/main    그 수업의 학생 명부 (번호·이름만 — QR의 수업 번호를 알아야 읽을 수 있음)
 *      pf_roster/main                   전체 학생 명부 원본 (교사만)
 *      pf_photos/{사진}                 사진 (압축한 JPEG)
 *  - 사진 값: "fs:<사진ID>" (파이어베이스) 또는 "https://..." (예전 구글 드라이브 사진)
 * ===================================================================== */

const SDK = 'https://www.gstatic.com/firebasejs/13.4.0/';
const CFG = window.PF_CONFIG || {};
const OWNER = String(CFG.ownerEmail || '').trim().toLowerCase();
const params = new URLSearchParams(location.search);
const SERVER_VIEW = params.get('view') || '';
const SERVER_CLASS_ID = params.get('classId') || '';
const IS_STUDENT = SERVER_VIEW === 'student_submit';
const BASE_APP_URL = location.origin + location.pathname;

let FB = null;           // { db, auth, fs, au }
let unsubs = [];

const defaultSettings = {
    title: "수업 포트폴리오 대시보드", themeColor: "#312e81", bgImage: "",
    geminiApiKey: "", geminiModel: "gemini-2.5-flash",
    aiPrompt: "다음 학생의 활동 사진과 소감글을 바탕으로, 학교생활기록부나 수행평가 피드백에 들어갈 만한 긍정적이고 구체적인 교사용 평어(1~2문장)를 작성해 줘. 존댓말로 작성해.",
    categories: [{ id: 'general', name: '일반 수업', color: '#6366f1' }, { id: 'assessment', name: '수행 평가', color: '#f43f5e' }, { id: 'reuse', name: '우수 수업(보관)', color: '#f59e0b' }]
};
let appSettings = { ...defaultSettings };
try {
    const ls = JSON.parse(localStorage.getItem('pf_settings_cache') || 'null');
    if (ls && Array.isArray(ls.categories)) appSettings = { ...defaultSettings, ...ls };
} catch (e) {}
try { appSettings.bgImage = localStorage.getItem('pf_bg') || ''; } catch (e) {}

let state = { currentView: 'dashboard', selectedClassId: null, portfolios: [], isGalleryMode: false, user: null };
let currentCategory = 'all';
let lightboxSubId = null;

/* ---------------- 공통 도우미 ---------------- */
function escapeHtml(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
function $(id) { return document.getElementById(id); }
function extractYear(dateStr) { const m = String(dateStr || '').match(/\b(20[2-3]\d)\b/); return m ? m[1] : ''; }
function formatDisplayDate(dateStr) {
    if (!dateStr) return '';
    const s = String(dateStr);
    if (s.includes('GMT') || /[a-zA-Z]{3} [a-zA-Z]{3}/.test(s)) {
        const d = new Date(s);
        if (!isNaN(d.getTime())) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }
    return s;
}
function nowText() { return new Date().toLocaleString('ko-KR'); }
function getItem() { return state.portfolios.find(p => p.id === state.selectedClassId); }
function findSub(item, subId) { return item ? (item.studentSubmissions || []).find(s => s.id === subId) : null; }
function countStudents(item) {
    const names = new Set();
    (item.studentSubmissions || []).forEach(s => { if (s.photos && s.photos.length > 0 && String(s.name || '').trim()) names.add(String(s.name).replace(/\s+/g, '')); });
    return names.size;
}
// 🔑 학생 수정용 비밀번호: 숫자 4자리를 알아볼 수 없는 값(SHA-256)으로 바꿔 저장
async function pinHash(pin) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('edu-portfolio-pin-v1|' + String(pin)));
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}
function pinRef(cid, sid) { return FB.fs.doc(FB.db, 'pf_classes', cid, 'pins', sid); }
// 비밀번호를 안다는 증거: 매번 새 숫자(n)와 섞은 값(t)을 보냄 → 지난 증거를 다시 쓸 수 없음
function randHex(n) { return Array.from(crypto.getRandomValues(new Uint8Array(n))).map(b => b.toString(16).padStart(2, '0')).join(''); }
async function sha256Hex(s) { return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))).map(b => b.toString(16).padStart(2, '0')).join(''); }
async function keyProof(h) { const n = randHex(12); return { p: h, n, t: await sha256Hex(h + n), at: FB.fs.serverTimestamp() }; }
// QR은 외부 사이트를 거치지 않고 이 앱 안에서 그림 (qrcode.js)
const qrCache = new Map();
function qrData(url) {
    if (!qrCache.has(url)) { const q = qrcode(0, 'M'); q.addData(url); q.make(); qrCache.set(url, 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(q.createSvgTag({ cellSize: 12, margin: 36 }))); }
    return qrCache.get(url);
}
function showToast(msg) {
    const t = $('toast-message'), tt = $('toast-text'); if (!t || !tt) return;
    tt.innerText = msg; t.classList.remove('hidden');
    clearTimeout(showToast._t); showToast._t = setTimeout(() => t.classList.add('hidden'), 2500);
}
function gate(message, button, onClick) {
    const g = $('login-gate');
    if (!message) { g.classList.add('hidden'); return; }
    $('gate-msg').innerText = message;
    const b = $('gate-btn');
    if (button) { b.innerText = button; b.onclick = onClick; b.classList.remove('hidden'); } else b.classList.add('hidden');
    g.classList.remove('hidden');
}
function fbErr(e) {
    const code = (e && e.code) || '';
    if (/permission/i.test(code + (e && e.message))) return '권한이 없습니다. (Firestore 보안 규칙의 이메일과 로그인한 계정이 같은지 확인해 주세요)';
    return (e && e.message) || String(e);
}

/* ---------------- 사진: 압축 · 저장 · 표시 ---------------- */
const PLACEHOLDER = "data:image/svg+xml;utf8," + encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg' width='400' height='300'><rect width='100%' height='100%' fill='#f1f5f9'/><text x='50%' y='52%' font-size='22' text-anchor='middle' fill='#94a3b8'>불러오는 중…</text></svg>");
const BROKEN = "data:image/svg+xml;utf8," + encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg' width='400' height='300'><rect width='100%' height='100%' fill='#f1f5f9'/><text x='50%' y='52%' font-size='22' text-anchor='middle' fill='#94a3b8'>사진을 불러올 수 없음</text></svg>");
const photoCache = new Map(); // id → dataURL | Promise

function isFsRef(ref) { return String(ref || '').indexOf('fs:') === 0; }
function getPhoto(id) {
    if (photoCache.has(id)) return Promise.resolve(photoCache.get(id));
    const p = FB.fs.getDoc(FB.fs.doc(FB.db, 'pf_photos', id)).then(s => (s.exists() ? s.data().data : null)).catch(() => null);
    photoCache.set(id, p);
    p.then(v => photoCache.set(id, v));
    return p;
}
function resolvePhoto(ref) { return isFsRef(ref) ? getPhoto(String(ref).slice(3)) : Promise.resolve(ref); }
function imgHtml(ref, cls) {
    const r = String(ref || '');
    const cached = isFsRef(r) ? photoCache.get(r.slice(3)) : r;
    const src = typeof cached === 'string' ? cached : PLACEHOLDER;
    return `<img data-ref="${escapeHtml(r)}" src="${escapeHtml(src)}" onerror="this.onerror=null;this.src=BROKEN" class="${cls}">`;
}
function hydrate(root) {
    (root || document).querySelectorAll('img[data-ref^="fs:"]').forEach(img => {
        if (img.src !== PLACEHOLDER) return;
        const ref = img.dataset.ref;
        resolvePhoto(ref).then(d => { if (img.dataset.ref === ref) img.src = d || BROKEN; });
    });
}

// 사진을 1장당 약 0.9MB 이하(Firestore 문서 한도 1MB)로 줄입니다
function resizeImage(file, callback) {
    const reader = new FileReader();
    reader.onload = function (e) {
        const img = new Image();
        img.onload = function () {
            const tries = [[1280, 0.75], [1100, 0.65], [900, 0.6], [700, 0.5]];
            let out = '';
            for (const [MAX, q] of tries) {
                let w = img.width, h = img.height;
                if (w > h) { if (w > MAX) { h *= MAX / w; w = MAX; } } else { if (h > MAX) { w *= MAX / h; h = MAX; } }
                const c = document.createElement('canvas'); c.width = Math.round(w); c.height = Math.round(h);
                const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); ctx.drawImage(img, 0, 0, c.width, c.height);
                out = c.toDataURL('image/jpeg', q);
                if (out.length < 600000) break;
            }
            callback(out);
        };
        img.onerror = function () { alert('사진을 읽을 수 없습니다: ' + file.name); };
        img.src = e.target.result;
    };
    reader.readAsDataURL(file);
}
let uploadFilesBase64 = [];
function previewImages(input, containerId) { if (input.files) Array.from(input.files).forEach(file => resizeImage(file, d => { uploadFilesBase64.push(d); renderPreviews(containerId); })); input.value = ''; }
function renderPreviews(containerId) {
    $(containerId).innerHTML = uploadFilesBase64.map((src, idx) => `<div class="relative aspect-square bg-slate-200 rounded-xl overflow-hidden border shadow-sm group"><img src="${src}" class="w-full h-full object-cover"><button type="button" onclick="removeImage(${idx}, '${containerId}')" class="absolute top-1 right-1 bg-rose-500 text-white rounded-full w-7 h-7 flex items-center justify-center shadow-lg opacity-90 hover:opacity-100 hover:scale-110 transition-all"><i class="fa-solid fa-xmark text-sm"></i></button></div>`).join('');
}
function removeImage(index, containerId) { uploadFilesBase64.splice(index, 1); renderPreviews(containerId); }

async function uploadPhotos(cid, dataUrls, onProgress) {
    const refs = [];
    for (let i = 0; i < dataUrls.length; i++) {
        if (onProgress) onProgress(i + 1, dataUrls.length);
        const r = FB.fs.doc(FB.fs.collection(FB.db, 'pf_photos'));
        await FB.fs.setDoc(r, { cid: cid, data: dataUrls[i], createdAt: Date.now() });
        photoCache.set(r.id, dataUrls[i]);
        refs.push('fs:' + r.id);
    }
    return refs;
}
// 여러 학생이 함께 나온 사진은 사진 파일 하나를 여러 작품이 같이 씁니다.
// owner: 지금 사진을 빼는 곳 { subId } 또는 { teacher: 수업id } — 다른 곳에서 아직 쓰는 사진은 지우지 않음. 'force' = 그냥 지움
function photoUsedElsewhere(ref, owner) {
    return state.portfolios.some(p =>
        (!(owner && owner.teacher === p.id) && (p.teacherPhotos || []).includes(ref)) ||
        (p.studentSubmissions || []).some(s => !(owner && owner.subId === s.id) && (s.photos || []).includes(ref)));
}
function deletePhotoDocs(refs, owner) {
    return Promise.all((refs || []).filter(isFsRef).filter(r => owner === 'force' || !photoUsedElsewhere(r, owner)).map(r => FB.fs.deleteDoc(FB.fs.doc(FB.db, 'pf_photos', r.slice(3))).catch(() => {})));
}

/* ---------------- 학생 명부 (번호·이름 고정) ---------------- */
let roster = [], rosterInfo = { grade: '', cls: '', state: 'open', closedLabel: '' };
function setRosterInfo(d) {
    rosterInfo = { grade: String((d && d.grade) || ''), cls: String((d && d.cls) || ''), state: (d && d.state) || 'open', closedLabel: String((d && d.closedLabel) || '') };
    renderRosterLinkBanner();
}
/* 학년도 마감: 백업 파일을 받고 pf_roster/main.state = waiting. 통합앱이 새 명부를 보내면 명부가 통째로 바뀌고 state = open */
function renderRosterLinkBanner() {
    let b = document.getElementById('roster-link-banner');
    const show = rosterInfo.state === 'waiting' && !IS_STUDENT && !!state.user;
    if (!show) { if (b) b.remove(); } else {
        if (!b) { b = document.createElement('div'); b.id = 'roster-link-banner'; b.className = 'sticky top-0 z-50 bg-indigo-700 text-white text-sm font-bold text-center px-4 py-2'; document.body.insertBefore(b, document.body.firstChild); }
        b.innerText = '🔒 「' + rosterInfo.closedLabel + '」 마감됨 · 통합앱에서 새 명부를 보내면 학생 명부가 새 반으로 바뀝니다. (작품은 수업 날짜로 학년도가 나뉘어 그대로 남습니다)';
    }
    const st = document.getElementById('roster-link-state');
    if (st) st.innerText = rosterInfo.state === 'waiting' ? '🔒 「' + rosterInfo.closedLabel + '」 마감됨 — 통합앱의 새 명부를 기다리는 중' : '';
}
async function closeSchoolYear() {
    const d = new Date(), def = (d.getMonth() < 2 ? d.getFullYear() - 1 : d.getFullYear()) + '학년도';
    const label = (prompt('마감할 학년도 이름을 확인해 주세요.\n\n마감하면\n① 지금까지의 수업·작품·평어를 백업 파일로 PC에 받습니다. (사진 원본은 클라우드에 그대로 있습니다)\n② 통합앱에서 새 명부를 보낼 때까지 기다리고, 보내면 학생 명부가 새 반으로 바뀝니다.', def) || '').trim();
    if (!label) return;
    try {
        exportBackup();
        await FB.fs.setDoc(FB.fs.doc(FB.db, 'pf_roster', 'main'), { state: 'waiting', closedLabel: label, closedAt: Date.now() }, { merge: true });
        setRosterInfo(Object.assign({}, rosterInfo, { state: 'waiting', closedLabel: label }));
        alert('✅ 「' + label + '」을 마감했습니다. 백업 파일을 확인해 주세요.\n이제 통합앱에서 새 학년도 명부를 [보내기] 하면 학생 명부가 바뀝니다.');
    } catch (e) { alert('마감하지 못했습니다: ' + fbErr(e)); }
}
/* 전체 명부(교사만 읽음)를 수업마다 넣어 둠 → 학생은 QR에 든 수업 번호가 있어야 이름 목록을 볼 수 있음.
   수업 문서의 rosterAt 으로 옛 명부인지 알아냄. 학년도 마감 전에 만든 수업에는 새 반 명부를 넣지 않음 */
let rosterSrc = null, rosterSyncing = false, rosterSyncFailed = false;
function classesNeedingRoster(classes, src) {
    return [...classes].filter(([, c]) => (Number(c.rosterAt) || 0) < src.at && (Number(c.createdAt) || 0) > src.closedAt).map(([id]) => id);
}
async function syncClassRosters() {
    if (IS_STUDENT || !rosterSrc || !gotClasses || rosterSyncing || rosterSyncFailed) return;
    const src = rosterSrc, ids = classesNeedingRoster(classDocs, src);
    if (!ids.length) return;
    rosterSyncing = true;
    try {
        const F = FB.fs;
        for (let i = 0; i < ids.length; i += 200) {
            const b = F.writeBatch(FB.db);
            ids.slice(i, i + 200).forEach(id => {
                b.set(F.doc(FB.db, 'pf_classes', id, 'roster', 'main'), { students: src.students, at: src.at });
                b.update(F.doc(FB.db, 'pf_classes', id), { rosterAt: src.at });
            });
            await b.commit();
        }
    } catch (e) { rosterSyncFailed = true; console.error(e); showToast('수업에 학생 명부를 넣지 못했습니다. 새로고침해 주세요.'); }
    rosterSyncing = false;
    syncClassRosters(); // 저장하는 사이 새로 생긴 수업·바뀐 명부
}
function rosterLabel(s) { return s.no + '번 ' + s.name; }
function setRoster(list) {
    roster = (Array.isArray(list) ? list : []).filter(s => s && String(s.name || '').trim()).map(s => ({ no: Number(s.no) || 0, name: String(s.name).trim() })).sort((a, b) => a.no - b.no);
    const dl = $('roster-list'); if (dl) dl.innerHTML = roster.map(s => `<option value="${escapeHtml(rosterLabel(s))}"></option>`).join('');
    renderStudentNameSelect();
    if (state.currentView === 'portfolio-detail' && getItem()) renderRosterStatus(getItem());
}
function renderStudentNameSelect() {
    const sel = $('s-name-select'), inp = $('s-name'); if (!sel || !inp) return;
    if (!roster.length) { sel.classList.add('hidden'); inp.classList.remove('hidden'); return; }
    const cur = sel.value;
    sel.innerHTML = '<option value="">👇 내 번호와 이름을 고르세요</option>' + roster.map(s => `<option value="${escapeHtml(rosterLabel(s))}">${escapeHtml(rosterLabel(s))}</option>`).join('') + '<option value="__other">✏️ 명단에 없어요 (모둠·직접 쓰기)</option>';
    if (cur) sel.value = cur;
    sel.classList.remove('hidden');
    onStudentNameSelect();
}
let studentFriends = [];
function renderStudentFriends() {
    const row = $('s-friends-row'); if (!row) return;
    row.classList.toggle('hidden', !roster.length);
    const me = getStudentName(); studentFriends = studentFriends.filter(x => x !== me);
    $('s-friends').classList.toggle('hidden', !studentFriends.length);
    $('s-friends').innerText = studentFriends.length ? '👫 함께: ' + studentFriends.join(', ') : '';
}
async function pickStudentFriends() {
    const r = await pickStudent('함께 만든 친구를 골라 주세요', '고른 친구들 포트폴리오에도 이 작품이 똑같이 들어가요.', true, studentFriends);
    if (r) { studentFriends = r.map(x => x.label); renderStudentFriends(); }
}
function onStudentNameSelect() {
    const sel = $('s-name-select'), inp = $('s-name');
    inp.classList.toggle('hidden', !(sel.value === '__other'));
    if (sel.value === '__other') inp.focus();
    renderStudentFriends();
}
function getStudentName() {
    const sel = $('s-name-select');
    if (roster.length && sel && sel.value && sel.value !== '__other') return sel.value;
    if (roster.length && sel && !sel.value) return '';
    return $('s-name').value.trim();
}
function rosterToText() { return roster.map(s => s.no + ' ' + s.name).join('\n'); }
function parseRosterText(t) {
    const out = [], bad = [];
    String(t || '').split(/\r?\n/).forEach(line => {
        const l = line.trim(); if (!l) return;
        const m = l.match(/^(\d+)\s*(?:번|\.|,|\t)?\s*(.+)$/);
        if (m && m[2].trim()) out.push({ no: Number(m[1]), name: m[2].trim().slice(0, 30) }); else bad.push(l);
    });
    out.sort((a, b) => a.no - b.no);
    return { out, bad };
}
function showRosterSettings() {
    $('set-roster').value = rosterToText(); $('set-grade').value = rosterInfo.grade; $('set-cls').value = rosterInfo.cls;
    $('roster-count').innerText = roster.length ? `(현재 ${roster.length}명)` : '(비어 있음)';
    renderRosterLinkBanner();
}
async function saveRoster() {
    const { out, bad } = parseRosterText($('set-roster').value);
    if (bad.length) { alert('이 줄은 "번호 이름" 모양이 아니라 저장할 수 없습니다:\n' + bad.slice(0, 5).join('\n')); return; }
    const nos = out.map(s => s.no); if (new Set(nos).size !== nos.length) { alert('같은 번호가 두 번 있습니다. 확인해 주세요.'); return; }
    try {
        const grade = String($('set-grade').value || '').trim(), cls = String($('set-cls').value || '').trim();
        await FB.fs.setDoc(FB.fs.doc(FB.db, 'pf_roster', 'main'), { students: out, grade, cls, updatedAt: Date.now() }, { merge: true });
        setRosterInfo({ grade, cls });
        setRoster(out); showRosterSettings(); showToast(`명부를 저장했습니다. (${out.length}명)`);
    } catch (e) { alert('명부 저장 실패: ' + fbErr(e)); }
}

/* ---------------- 👤 학생 고르기 창 (이름 타이핑 대신 명부에서 한 번 클릭) ---------------- */
let pickResolve = null, pickMulti = false, pickSel = [];
// 결과: { label: '3번 김철수', name: '김철수', no: 3 } 또는 직접 쓴 경우 { label: '3모둠', name: '3모둠' }, 닫으면 null
// multi: true 이면 여러 명을 골라 배열로 돌려줌
function pickStudent(title, desc, multi, pre) {
    if (pickResolve) pickResolve(null);
    pickMulti = !!multi; pickSel = [];
    if (multi && pre && pre.length) roster.forEach(s => { if (pre.includes(rosterLabel(s))) pickSel.push({ label: rosterLabel(s), name: s.name, no: s.no }); });
    $('pick-title').innerText = title; $('pick-desc').innerText = (desc || '') + (multi ? ' 여러 명이 함께 나온 사진이면 모두 눌러 고르세요.' : '');
    $('pick-other').value = '';
    $('pick-multi-bar').classList.toggle('hidden', !multi); $('pick-other-label').innerText = multi ? '추가' : '확인'; updatePickMulti();
    $('pick-grid').innerHTML = roster.length
        ? roster.map((s, i) => `<button onclick="pickRoster(${i})" data-pick="${i}" class="text-left px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-indigo-50 hover:border-indigo-300 text-sm font-bold text-slate-700"><i class="pick-check fa-solid fa-check mr-1"></i><span class="pick-no text-indigo-500 mr-1">${s.no}</span>${escapeHtml(s.name)}</button>`).join('')
        : '<p class="col-span-full text-sm text-slate-400">학생 명부가 비어 있어요. 아래에 이름을 직접 쓰거나, 설정(⚙️) → 학생 명부를 먼저 넣어 주세요.</p>';
    updatePickMulti();
    $('modal-pick-student').classList.remove('hidden');
    if (!roster.length) setTimeout(() => $('pick-other').focus(), 50);
    return new Promise(res => { pickResolve = res; });
}
function closePickStudent(v) { $('modal-pick-student').classList.add('hidden'); const r = pickResolve; pickResolve = null; if (r) r(v); }
function pickRoster(i) {
    const s = roster[i]; if (!s) return;
    const v = { label: rosterLabel(s), name: s.name, no: s.no };
    if (!pickMulti) { closePickStudent(v); return; }
    const k = pickSel.findIndex(x => x.label === v.label);
    if (k >= 0) pickSel.splice(k, 1); else pickSel.push(v);
    updatePickMulti();
}
function pickOther() {
    const v = $('pick-other').value.trim(); if (!v) { $('pick-other').focus(); return; }
    const o = { label: v.slice(0, 40), name: v.slice(0, 40) };
    if (!pickMulti) { closePickStudent(o); return; }
    if (!pickSel.some(x => x.label === o.label)) pickSel.push(o);
    $('pick-other').value = ''; updatePickMulti();
}
function updatePickMulti() {
    document.querySelectorAll('#pick-grid [data-pick]').forEach(b => {
        b.classList.toggle('pick-on', pickSel.some(x => x.label === rosterLabel(roster[b.dataset.pick])));
    });
    if (!pickMulti) return;
    $('pick-multi-info').innerText = pickSel.length ? '✔ ' + pickSel.map(x => x.label).join(', ') : '함께한 학생을 모두 눌러 고르세요. (다시 누르면 빠져요)';
    $('pick-multi-ok').innerText = pickSel.length ? `${pickSel.length}명으로 정하기` : '고르기 끝';
    $('pick-multi-ok').disabled = !pickSel.length;
}
function pickMultiDone() { if (!pickSel.length) { alert('학생을 한 명 이상 골라 주세요.'); return; } closePickStudent(pickSel.slice()); }
async function pickForAppend() {
    const r = await pickStudent('누구 작품으로 올릴까요?', '고른 학생마다 그 학생의 작품으로 저장되고 제출 인원에 들어갑니다.', true);
    if (r && r.length) $('ta-student-name').value = r.map(x => x.label).join(', ');
}

/* ---------------- 바탕화면 앱 아이콘 (앱 설치) ---------------- */
let deferredInstall = null;
if ('serviceWorker' in navigator) window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredInstall = e; updateInstallUI(); });
window.addEventListener('appinstalled', () => { deferredInstall = null; updateInstallUI(); showToast('앱 아이콘이 만들어졌습니다! 바탕화면에서 열어 보세요.'); });
function isStandaloneApp() { return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true; }
function updateInstallUI() {
    const btn = $('btn-install'), desc = $('install-desc'); if (!btn || !desc) return;
    if (isStandaloneApp()) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-check mr-1"></i>앱으로 실행 중'; btn.classList.add('opacity-60'); desc.innerText = '지금 바탕화면 아이콘(앱)으로 열려 있습니다.'; }
}
function installGuideText() {
    const ua = navigator.userAgent;
    if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return '아이폰·아이패드는 이렇게 만들어요.\n\n1. 사파리(Safari)로 이 주소를 엽니다.\n2. 아래쪽(또는 위쪽) 공유 버튼(네모에 위 화살표)을 누릅니다.\n3. [홈 화면에 추가]를 누르고 [추가]를 누릅니다.';
    if (/Android/i.test(ua)) return '안드로이드는 이렇게 만들어요.\n\n1. 크롬 오른쪽 위 ⋮ 메뉴를 누릅니다.\n2. [홈 화면에 추가] 또는 [앱 설치]를 누릅니다.\n(삼성 인터넷: 아래 ≡ 메뉴 → [현재 페이지 추가] → [홈 화면])';
    if (/Edg\//.test(ua)) return '엣지(Edge)는 이렇게 만들어요.\n\n1. 오른쪽 위 … 메뉴를 누릅니다.\n2. [앱] → [이 사이트를 앱으로 설치]를 누릅니다.\n\n이미 설치했다면 바탕화면이나 시작 메뉴에서 "수업포트폴리오"를 찾아 보세요.';
    if (/Chrome\//.test(ua)) return '크롬은 이렇게 만들어요.\n\n1. 주소창 오른쪽의 설치 아이콘(모니터에 아래 화살표)을 누르거나,\n2. 오른쪽 위 ⋮ 메뉴 → [전송, 저장, 공유] → [페이지를 앱으로 설치] (또는 [바로가기 만들기] → "창으로 열기" 체크)를 누릅니다.\n\n이미 설치했다면 바탕화면이나 시작 메뉴에서 "수업포트폴리오"를 찾아 보세요.';
    return '이 브라우저에서는 바로 만들 수 없습니다.\n크롬이나 엣지로 이 주소를 연 뒤 다시 눌러 주세요.';
}
async function installApp() {
    if (isStandaloneApp()) { alert('이미 앱 아이콘으로 열려 있습니다.'); return; }
    if (deferredInstall) {
        const ev = deferredInstall; deferredInstall = null;
        ev.prompt();
        try { const r = await ev.userChoice; if (r && r.outcome === 'dismissed') showToast('설치를 취소했습니다. 다시 누르면 안내가 나옵니다.'); } catch (e) {}
        return;
    }
    alert(installGuideText());
}

/* ---------------- 시작 ---------------- */
window.onload = function () { boot().catch(e => { console.error(e); gate('앱을 시작하지 못했습니다.\n' + (e.message || e), '다시 시도', () => location.reload()); }); };

async function boot() {
    applyTheme();
    renderCategoryTabs(); renderCategoryOptions();
    const fbc = CFG.firebase || {};
    if (!fbc.apiKey || /여기에/.test(fbc.apiKey + fbc.projectId)) { gate('설정이 아직 끝나지 않았습니다.\nconfig.js 파일에 파이어베이스 설정값을 입력해 주세요. (설치 안내서 참고)'); return; }
    gate('불러오는 중입니다...');
    const [appM, fsM, auM] = await Promise.all([import(SDK + 'firebase-app.js'), import(SDK + 'firebase-firestore.js'), import(SDK + 'firebase-auth.js')]);
    const app = appM.initializeApp(fbc);
    let db;
    try { db = fsM.initializeFirestore(app, { localCache: fsM.persistentLocalCache({ tabManager: fsM.persistentMultipleTabManager() }) }); }
    catch (e) { db = fsM.getFirestore(app); }
    FB = { db, fs: fsM, au: auM, auth: auM.getAuth(app) };
    FB.auth.languageCode = 'ko';

    if (IS_STUDENT) { await startStudent(); return; }

    if (/KAKAOTALK|NAVER\(inapp|Instagram|FBAN|FBAV|Line\//i.test(navigator.userAgent)) {
        gate('카카오톡 같은 앱 안의 브라우저에서는 구글 로그인이 되지 않습니다.\n메뉴에서 [다른 브라우저로 열기]를 선택해 크롬이나 사파리에서 열어 주세요.'); return;
    }
    let started = false;
    auM.onAuthStateChanged(FB.auth, user => {
        if (!user) { if (started) { location.reload(); return; } showLogin(); return; }
        if (OWNER && String(user.email || '').toLowerCase() !== OWNER) {
            showLogin('이 앱을 관리할 수 없는 계정입니다: ' + user.email + '\n지정된 계정으로 로그인해 주세요.');
            auM.signOut(FB.auth); return;
        }
        if (started) return;
        started = true;
        startTeacher(user).catch(e => {
            console.error(e);
            if (/permission/i.test((e.code || '') + e.message)) gate('저장소 접근이 거부되었습니다: ' + user.email + '\nFirestore 보안 규칙에 이 이메일을 적고 [게시]했는지 확인해 주세요.', '로그아웃', () => auM.signOut(FB.auth));
            else gate('자료를 불러오지 못했습니다.\n' + (e.message || e), '다시 시도', () => location.reload());
        });
    });
}

function showLogin(message) {
    gate(message || '선생님 구글 계정으로 로그인해 주세요.', 'Google 계정으로 로그인', () => {
        const p = new FB.au.GoogleAuthProvider();
        p.setCustomParameters(OWNER ? { login_hint: OWNER } : { prompt: 'select_account' });
        FB.au.signInWithPopup(FB.auth, p).catch(e => {
            const c = (e && e.code) || '';
            let m = (e && e.message) || String(e);
            if (c === 'auth/popup-blocked') m = '팝업이 차단되었습니다. 팝업 차단을 해제한 뒤 다시 눌러 주세요.';
            else if (c === 'auth/popup-closed-by-user' || c === 'auth/cancelled-popup-request') m = '로그인 창이 닫혔습니다.';
            else if (c === 'auth/unauthorized-domain') m = '파이어베이스 콘솔 → Authentication → 설정 → 승인된 도메인에 ' + location.hostname + ' 을 추가해 주세요.';
            else if (c === 'auth/operation-not-allowed') m = '파이어베이스 콘솔 → Authentication → 로그인 방법에서 Google 을 사용 설정해 주세요.';
            showLogin('로그인하지 못했습니다.\n' + m);
        });
    });
}

function logout() { if (confirm('로그아웃할까요?')) { unsubs.forEach(u => u()); unsubs = []; FB.au.signOut(FB.auth); } }

/* ---------------- 교사: 실시간 데이터 ---------------- */
let classDocs = new Map(), subDocs = new Map(), evalDocs = new Map();
let gotClasses = false, gotSubs = false, gotEvals = false;

async function startTeacher(user) {
    state.user = user;
    const sd = await FB.fs.getDoc(FB.fs.doc(FB.db, 'pf_settings', 'main'));
    if (sd.exists()) { const bg = appSettings.bgImage; appSettings = { ...defaultSettings, ...sd.data(), bgImage: bg }; cacheSettings(); }
    applyTheme(); renderCategoryTabs(); renderCategoryOptions();
    if ($('account-email')) $('account-email').innerText = user.email;
    unsubs.push(FB.fs.onSnapshot(FB.fs.doc(FB.db, 'pf_roster', 'main'), s => { setRosterInfo(s.exists() ? s.data() : null); setRoster(s.exists() ? s.data().students : []); if (state.currentView === 'settings') showRosterSettings(); }, () => {}));

    // 서버에서 확인된 최신 명부만 수업에 넣음 (기기에 저장된 옛 명부로 덮어쓰지 않도록)
    unsubs.push(FB.fs.onSnapshot(FB.fs.doc(FB.db, 'pf_roster', 'main'), { includeMetadataChanges: true }, s => {
        if (!s.exists() || s.metadata.fromCache || s.metadata.hasPendingWrites) return;
        const d = s.data();
        rosterSrc = { students: (Array.isArray(d.students) ? d.students : []).filter(x => x && String(x.name || '').trim()).map(x => ({ no: Number(x.no) || 0, name: String(x.name).trim() })), at: Number(d.updatedAt) || 1, closedAt: Number(d.closedAt) || 0 };
        syncClassRosters();
    }, () => {}));

    await new Promise((resolve, reject) => {
        const ready = () => { if (gotClasses && gotSubs && gotEvals) resolve(); };
        const F = FB.fs;
        unsubs.push(F.onSnapshot(F.collection(FB.db, 'pf_classes'), snap => {
            classDocs = new Map(snap.docs.map(d => [d.id, d.data()])); gotClasses = true; ready(); scheduleRebuild(); syncClassRosters();
        }, reject));
        unsubs.push(F.onSnapshot(F.collectionGroup(FB.db, 'subs'), snap => {
            subDocs = new Map(snap.docs.map(d => [d.id, { ...d.data(), _cid: d.ref.parent.parent.id }])); gotSubs = true; ready(); scheduleRebuild();
        }, reject));
        unsubs.push(F.onSnapshot(F.collectionGroup(FB.db, 'evals'), snap => {
            evalDocs = new Map(snap.docs.map(d => [d.id, d.data()])); gotEvals = true; ready(); scheduleRebuild();
        }, reject));
    });
    rebuildPortfolios();
    gate(null);
    if (SERVER_VIEW === 'teacher_input') routeTo('teacher-input');
    else if (SERVER_VIEW === 'teacher_append') {
        state.selectedClassId = SERVER_CLASS_ID;
        const it = getItem();
        $('teacher-append-target-title').innerText = '📌 대상 수업: ' + (it ? it.title : '(찾을 수 없음)');
        routeTo('teacher-append');
    } else routeTo('dashboard');
}

let rebuildTimer = null;
function scheduleRebuild() { if (!gotClasses || !gotSubs || !gotEvals) return; clearTimeout(rebuildTimer); rebuildTimer = setTimeout(() => { rebuildPortfolios(); refreshCurrentView(); }, 60); }

function rebuildPortfolios() {
    const subsBy = {};
    subDocs.forEach((s, id) => {
        (subsBy[s._cid] = subsBy[s._cid] || []).push({
            id, name: s.name || '', comment: s.comment || '', photos: s.photos || [], timestamp: s.ts || '', createdAt: s.createdAt || 0,
            compliments: s.compliments || [], hasPin: !!s.hasPin, evaluation: (evalDocs.get(id) || {}).text || ''
        });
    });
    const list = [];
    classDocs.forEach((c, id) => {
        const subs = (subsBy[id] || []).sort((a, b) => a.createdAt - b.createdAt);
        list.push({ id, category: c.category || 'general', date: c.date || '', title: c.title || '', subject: c.subject || '', objective: c.objective || '', content: c.content || '', method: c.method || '', evalCriteria: c.evalCriteria || '', reqComment: c.reqComment === 'false' ? 'false' : 'true', teacherPhotos: c.teacherPhotos || [], createdAt: c.createdAt || 0, mode: c.mode || 'upload', closeAt: Number(c.closeAt) || 0, groups: Array.isArray(c.groups) ? c.groups : [], studentSubmissions: subs });
    });
    list.sort((a, b) => String(b.date).localeCompare(String(a.date)) || (b.createdAt - a.createdAt));
    state.portfolios = list;
}

function refreshCurrentView() {
    if (state.currentView === 'dashboard') { updateYearDropdown(); renderDashboard(); }
    else if (state.currentView === 'portfolio-detail') { if (!getItem()) { routeTo('dashboard'); return; } renderDetail(); refreshOpenLightbox(); }
}

/* ---------------- 학생: QR 접속 ---------------- */
async function startStudent() {
    state.selectedClassId = SERVER_CLASS_ID;
    let snap;
    try { snap = await FB.fs.getDoc(FB.fs.doc(FB.db, 'pf_classes', SERVER_CLASS_ID)); } catch (e) { snap = null; }
    if (!snap || !snap.exists()) { gate('수업 정보를 찾을 수 없습니다.\n선생님께 QR 코드를 다시 받아 주세요.'); return; }
    const c = snap.data();
    const item = { id: SERVER_CLASS_ID, category: 'general', date: c.date || '', title: c.title || '', subject: c.subject || '', objective: c.objective || '', content: c.content || '', method: c.method || '', evalCriteria: c.evalCriteria || '', reqComment: c.reqComment === 'false' ? 'false' : 'true', teacherPhotos: c.teacherPhotos || [], mode: c.mode || 'upload', closeAt: Number(c.closeAt) || 0, groups: Array.isArray(c.groups) ? c.groups : [], studentSubmissions: [] };
    state.portfolios = [item];
    $('student-target-title').innerText = '📌 대상 수업: ' + item.title;
    if (item.reqComment === 'false') { $('s-comment').removeAttribute('required'); $('s-comment-label').innerHTML = '소감/의견 <span class="text-slate-400 text-xs font-normal">(선택)</span>'; }
    const F = FB.fs;
    try { const rs = await F.getDoc(F.doc(FB.db, 'pf_classes', SERVER_CLASS_ID, 'roster', 'main')); if (rs.exists()) setRoster(rs.data().students); } catch (e) {}
    unsubs.push(F.onSnapshot(F.doc(FB.db, 'pf_classes', SERVER_CLASS_ID), s => {
        if (!s.exists()) return; const d = s.data();
        Object.assign(item, { title: d.title || '', subject: d.subject || '', objective: d.objective || '', content: d.content || '', method: d.method || '', evalCriteria: d.evalCriteria || '', teacherPhotos: d.teacherPhotos || [], mode: d.mode || 'upload', closeAt: Number(d.closeAt) || 0, groups: Array.isArray(d.groups) ? d.groups : [] });
        if (state.currentView === 'portfolio-detail') renderDetail();
        if (state.currentView === 'group-enter') renderGroupEnterList(item);
        studentCloseUI(item);
    }, () => {}));
    unsubs.push(F.onSnapshot(F.collection(FB.db, 'pf_classes', SERVER_CLASS_ID, 'subs'), snap2 => {
        item.studentSubmissions = snap2.docs.map(d => { const s = d.data(); return { id: d.id, name: s.name || '', comment: s.comment || '', photos: s.photos || [], timestamp: s.ts || '', createdAt: s.createdAt || 0, compliments: s.compliments || [], hasPin: !!s.hasPin }; }).sort((a, b) => a.createdAt - b.createdAt);
        if (state.currentView === 'portfolio-detail') { renderGalleryGrid(); refreshOpenLightbox(); }
    }, () => {}));
    gate(null);
    studentCloseUI(item);
    if (classMode(item) !== 'upload') { studentGroupEnter(item); return; }
    routeTo('student-submit');
}

/* ---------------- ⏰ 제출 마감 (선생님이 켜고 끔 — 마감 뒤에는 보안 규칙도 막음) ---------------- */
function isClosed(item) { return !!(item && item.closeAt > 0 && Date.now() >= item.closeAt); }
function closeText(at) {
    const d = new Date(at), n = new Date(), hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    return d.toDateString() === n.toDateString() ? '오늘 ' + hm : `${d.getMonth() + 1}월 ${d.getDate()}일 ${hm}`;
}
function renderClose(item) {
    const b = $('btn-close-label'); if (!b || !item) return;
    b.innerText = !item.closeAt ? '마감 없음' : isClosed(item) ? '제출 마감됨' : closeText(item.closeAt) + ' 마감';
    $('btn-close').style.color = isClosed(item) ? '#be123c' : item.closeAt ? '#4338ca' : '';
}
async function setCloseAt(at) {
    const item = getItem(); if (!item) return; closePopMenus();
    try {
        await FB.fs.updateDoc(FB.fs.doc(FB.db, 'pf_classes', item.id), { closeAt: at }); item.closeAt = at; renderClose(item);
        showToast(!at ? '마감을 풀었습니다. 다시 제출할 수 있어요.' : at <= Date.now() ? '제출을 마감했습니다.' : closeText(at) + '에 자동으로 마감됩니다.');
    } catch (e) { alert('마감 설정 실패: ' + fbErr(e)); }
}
function setCloseCustom() { const v = $('close-custom').value, at = v ? new Date(v).getTime() : 0; if (!at) { alert('마감할 날짜와 시각을 골라 주세요.'); return; } setCloseAt(at); }
function openCloseMenu(ev) {
    const d = new Date(getItem().closeAt || Date.now() + 40 * 60000); d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
    $('close-custom').value = d.toISOString().slice(0, 16); togglePopMenu(ev, 'menu-close');
}
// 수업 등록 화면: 고른 값을 다음 수업에도 기억
function initCloseForm() {
    let s = {}; try { s = JSON.parse(localStorage.getItem('pf_close_default') || '{}'); } catch (e) {}
    $('t-close').value = s.on ? 'on' : ''; $('t-close-time').value = s.time || '14:30'; $('t-close-time').classList.toggle('hidden', !s.on);
}
function formCloseAt() {
    const on = $('t-close').value === 'on', time = $('t-close-time').value || '14:30';
    try { localStorage.setItem('pf_close_default', JSON.stringify({ on, time })); } catch (e) {}
    return on && $('t-date').value ? new Date($('t-date').value + 'T' + time).getTime() || 0 : 0;
}
function studentCloseUI(item) {
    if (!IS_STUDENT || !item) return;
    const c = isClosed(item), done = !$('student-done').classList.contains('hidden');
    $('student-closed').classList.toggle('hidden', !c || done);
    $('student-form-wrap').classList.toggle('hidden', c || done);
    $('student-close-note').innerText = item.closeAt && !c ? '⏰ ' + closeText(item.closeAt) + '까지 낼 수 있어요' : '';
}
setInterval(() => { const it = getItem(); if (!it || !it.closeAt) return; if (IS_STUDENT) studentCloseUI(it); else if (state.currentView === 'portfolio-detail') renderClose(it); }, 5000);

/* ---------------- 📥 작품 사진 한 번에 내려받기 (ZIP) ---------------- */
const CRC_T = (() => { const t = new Uint32Array(256); for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[i] = c >>> 0; } return t; })();
function crc32(u) { let c = 0xFFFFFFFF; for (let i = 0; i < u.length; i++) c = CRC_T[(c ^ u[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function makeZip(files) { // [{name, data:Uint8Array}] — 사진은 이미 압축되어 있어 그대로 묶음
    const enc = new TextEncoder(), parts = [], cen = []; let off = 0;
    const now = new Date(), dt = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate(), tm = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    files.forEach(f => {
        const nm = enc.encode(f.name), crc = crc32(f.data), n = f.data.length;
        const h = new DataView(new ArrayBuffer(30)); [[0, 0x04034b50, 4], [4, 20, 2], [6, 0x800, 2], [8, 0, 2], [10, tm, 2], [12, dt, 2], [14, crc, 4], [18, n, 4], [22, n, 4], [26, nm.length, 2], [28, 0, 2]].forEach(([o, v, s]) => s === 4 ? h.setUint32(o, v, true) : h.setUint16(o, v, true));
        const c = new DataView(new ArrayBuffer(46)); [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [8, 0x800, 2], [10, 0, 2], [12, tm, 2], [14, dt, 2], [16, crc, 4], [20, n, 4], [24, n, 4], [28, nm.length, 2], [42, off, 4]].forEach(([o, v, s]) => s === 4 ? c.setUint32(o, v, true) : c.setUint16(o, v, true));
        parts.push(h.buffer, nm, f.data); cen.push(c.buffer, nm); off += 30 + nm.length + n;
    });
    const size = cen.reduce((s, x) => s + x.byteLength, 0), e = new DataView(new ArrayBuffer(22));
    [[0, 0x06054b50, 4], [8, files.length, 2], [10, files.length, 2], [12, size, 4], [16, off, 4]].forEach(([o, v, s]) => s === 4 ? e.setUint32(o, v, true) : e.setUint16(o, v, true));
    return new Blob([...parts, ...cen, e.buffer], { type: 'application/zip' });
}
let zipBusy = false;
async function downloadClassPhotos() {
    const item = getItem(); if (!item || zipBusy) return;
    const safe = s => String(s || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || '이름 없음';
    const jobs = [], used = {};
    const push = (who, ref) => { const k = safe(who); used[k] = (used[k] || 0) + 1; jobs.push({ base: k + '_' + used[k], ref }); };
    (item.studentSubmissions || []).slice().sort((a, b) => String(a.name).localeCompare(String(b.name), 'ko', { numeric: true })).forEach(s => (s.photos || []).forEach(p => push(String(s.name).replace(/^(\d)번/, '0$1번'), p)));
    (item.teacherPhotos || []).forEach(p => push('선생님 사진', p));
    if (!jobs.length) { alert('내려받을 사진이 없습니다.'); return; }
    zipBusy = true;
    try {
        const files = [], missed = [];
        for (let i = 0; i < jobs.length; i += 6) {
            showToast(`사진 모으는 중 (${Math.min(i + 6, jobs.length)}/${jobs.length})`);
            await Promise.all(jobs.slice(i, i + 6).map(async j => {
                let d = isFsRef(j.ref) ? await getPhoto(String(j.ref).slice(3)) : null;
                const m = /^data:image\/(\w+);base64,(.+)$/.exec(d || '');
                if (!m) { if (isFsRef(j.ref)) photoCache.delete(String(j.ref).slice(3)); missed.push(j.base + (isFsRef(j.ref) ? '' : '  ' + j.ref)); return; }
                const bin = atob(m[2]), u = new Uint8Array(bin.length); for (let k = 0; k < bin.length; k++) u[k] = bin.charCodeAt(k);
                files.push({ name: j.base + '.' + (m[1] === 'jpeg' ? 'jpg' : m[1]), data: u });
            }));
        }
        files.sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true }));
        const notes = (item.studentSubmissions || []).filter(s => String(s.comment || '').trim()).map(s => s.name + '\r\n' + s.comment.trim().replace(/\r?\n/g, '\r\n'));
        if (notes.length) files.push({ name: '소감 모음.txt', data: new TextEncoder().encode('\ufeff' + notes.join('\r\n\r\n')) });
        if (missed.length) files.push({ name: '받지 못한 사진.txt', data: new TextEncoder().encode('\ufeff' + missed.join('\r\n')) });
        const a = document.createElement('a'); a.href = URL.createObjectURL(makeZip(files)); a.download = safe(formatDisplayDate(item.date) + ' ' + item.title) + '.zip'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
        if (missed.length) alert(`사진 ${jobs.length - missed.length}장을 내려받았습니다.\n${missed.length}장은 받지 못했습니다. 압축 파일 안의 [받지 못한 사진.txt]를 확인해 주세요.`);
        else showToast(`사진 ${jobs.length}장을 내려받았습니다.`);
    } catch (e) { alert('내려받기 실패: ' + fbErr(e)); }
    finally { zipBusy = false; }
}

/* ---------------- 화면 이동 ---------------- */
function routeTo(viewName) {
    if (IS_STUDENT && ['dashboard', 'settings', 'teacher-input', 'teacher-append'].includes(viewName)) return;
    document.querySelectorAll('.view-section').forEach(el => el.classList.add('hidden'));
    ['modal-qr-display', 'modal-qr-fullscreen', 'modal-new-class', 'modal-lightbox', 'modal-edit-sub'].forEach(id => $(id).classList.add('hidden'));
    lightboxSubId = null; closePopMenus(); if (pickResolve) closePickStudent(null);
    if (viewName !== 'group' && typeof stopRoom === 'function') stopRoom();
    if (viewName !== 'teacher-append') appendFromPC = false;
    state.currentView = viewName;
    uploadFilesBase64 = [];
    ['t-preview-container', 's-preview-container', 'ta-preview-container'].forEach(id => { if ($(id)) $(id).innerHTML = ''; });

    const navButtons = $('nav-buttons');
    if (navButtons) navButtons.style.display = (viewName === 'student-submit' || state.isGalleryMode || IS_STUDENT) ? 'none' : 'flex';

    if (viewName === 'dashboard') { state.isGalleryMode = false; navButtons.style.display = 'flex'; $('view-dashboard').classList.remove('hidden'); updateYearDropdown(); renderDashboard(); }
    else if (viewName === 'settings') {
        $('view-settings').classList.remove('hidden');
        $('set-title').value = appSettings.title; $('set-color').value = appSettings.themeColor; $('set-gemini-key').value = appSettings.geminiApiKey || '';
        updateInstallUI(); showRosterSettings();
        $('set-gemini-model').value = appSettings.geminiModel || 'gemini-2.5-flash'; $('set-ai-prompt').value = appSettings.aiPrompt; tempBgImage = appSettings.bgImage; renderSettingsCategories();
    }
    else if (viewName === 'teacher-input') { $('view-teacher-input').classList.remove('hidden'); $('t-date').value = new Date().toISOString().split('T')[0]; selectSubject('국어'); selectClassMode('upload', 't'); initCloseForm(); }
    else if (viewName === 'portfolio-detail') {
        $('view-portfolio-detail').classList.remove('hidden');
        const badge = $('mode-badge'), returnBtn = $('btn-return-teacher');
        if (state.isGalleryMode) {
            badge.className = "bg-rose-500 text-white px-3 py-1 rounded-full text-xs font-bold animate-pulse"; badge.innerHTML = "🧑‍🎓 학생 감상 및 제출 모드";
            document.querySelectorAll('.admin-only').forEach(el => el.classList.add('hidden'));
            if (returnBtn) returnBtn.classList.toggle('hidden', IS_STUDENT);
        } else {
            badge.className = "hidden"; badge.innerHTML = "";
            document.querySelectorAll('.admin-only').forEach(el => el.classList.remove('hidden'));
            if (returnBtn) returnBtn.classList.add('hidden');
        }
        // 학생 기기에서는 QR/목록 버튼도 숨김
        document.querySelectorAll('.teacher-only').forEach(el => el.classList.toggle('hidden', IS_STUDENT));
        $('btn-student-submit-again').classList.toggle('hidden', !IS_STUDENT);
        renderDetail();
    }
    else if (viewName === 'student-submit') { $('view-student-submit').classList.remove('hidden'); }
    else if (viewName === 'teacher-append') { $('view-teacher-append').classList.remove('hidden'); }
    else if (viewName === 'group-enter') { $('view-group-enter').classList.remove('hidden'); }
    else if (viewName === 'group') { $('view-group').classList.remove('hidden'); }
    window.scrollTo(0, 0);
}
function switchToTeacherMode() { if (IS_STUDENT) return; state.isGalleryMode = false; routeTo('portfolio-detail'); }
function switchToStudentGallery() { state.isGalleryMode = true; routeTo('portfolio-detail'); }

/* ---------------- 설정 ---------------- */
function cacheSettings() { try { const { bgImage, geminiApiKey, ...rest } = appSettings; localStorage.setItem('pf_settings_cache', JSON.stringify(rest)); } catch (e) {} }
function saveSettingsDoc() {
    cacheSettings();
    const { bgImage, ...rest } = appSettings;
    return FB.fs.setDoc(FB.fs.doc(FB.db, 'pf_settings', 'main'), rest).catch(e => alert('설정 저장 실패: ' + fbErr(e)));
}
function applyTheme() {
    $('nav-title').innerText = appSettings.title;
    if ($('dashboard-title')) $('dashboard-title').innerText = appSettings.title;
    $('main-nav').style.backgroundColor = appSettings.themeColor;
    $('app-body').style.backgroundImage = appSettings.bgImage ? `url(${appSettings.bgImage})` : 'none';
}
function selectSubject(subjectName) {
    $('t-subject').value = subjectName;
    document.querySelectorAll('.subject-btn').forEach(btn => btn.classList.toggle('active', btn.innerText === subjectName));
}
function getCatColor(catId) { const c = appSettings.categories.find(c => c.id === catId); return c ? c.color : '#64748b'; }
function getCatName(catId) { const c = appSettings.categories.find(c => c.id === catId); return c ? c.name : '미분류'; }
function renderCategoryTabs() {
    let html = `<button onclick="setCategory('all')" id="tab-all" class="category-tab ${currentCategory === 'all' ? 'active' : ''} pb-3 px-1 text-slate-500 hover:text-slate-800 transition-colors"><i class="fa-solid fa-layer-group mr-1"></i>전체 보기</button>`;
    appSettings.categories.forEach(cat => { html += `<button onclick="setCategory('${escapeHtml(cat.id)}')" id="tab-${escapeHtml(cat.id)}" class="category-tab ${currentCategory === cat.id ? 'active' : ''} pb-3 px-1 mx-4 text-slate-500 transition-colors"><span style="color:${escapeHtml(cat.color)}">●</span> ${escapeHtml(cat.name)}</button>`; });
    $('category-tabs').innerHTML = html;
}
function renderCategoryOptions() { $('t-category').innerHTML = appSettings.categories.map(c => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join(''); }
function renderSettingsCategories() { $('settings-category-list').innerHTML = appSettings.categories.map(cat => `<div class="flex items-center justify-between bg-white p-3 rounded-lg border shadow-sm"><div class="flex items-center space-x-2"><span class="w-4 h-4 rounded-full" style="background-color:${escapeHtml(cat.color)}"></span><span class="font-bold">${escapeHtml(cat.name)}</span></div><button onclick="deleteCategory('${escapeHtml(cat.id)}')" class="text-rose-500 hover:text-rose-700 p-1"><i class="fa-solid fa-trash"></i></button></div>`).join(''); }
function addCategory() { const name = $('new-cat-name').value.trim(); if (!name) return; appSettings.categories.push({ id: 'cat_' + Date.now(), name, color: $('new-cat-color').value }); saveSettingsDoc(); renderSettingsCategories(); renderCategoryTabs(); renderCategoryOptions(); $('new-cat-name').value = ''; }
function deleteCategory(id) { if (appSettings.categories.length <= 1) { alert('최소 1개의 폴더는 남겨두어야 합니다.'); return; } appSettings.categories = appSettings.categories.filter(c => c.id !== id); saveSettingsDoc(); renderSettingsCategories(); renderCategoryTabs(); renderCategoryOptions(); }
function setCategory(cat) { currentCategory = cat; renderCategoryTabs(); renderDashboard(); }
let tempBgImage = '';
function loadBgImage(input) { if (input.files && input.files[0]) resizeImage(input.files[0], d => { tempBgImage = d; }); }
function clearBgImage() { tempBgImage = ''; alert('배경이 지워졌습니다. 저장을 눌러주세요.'); }
function saveSettings() {
    appSettings.title = $('set-title').value; appSettings.themeColor = $('set-color').value; appSettings.bgImage = tempBgImage;
    appSettings.geminiApiKey = $('set-gemini-key').value.trim(); appSettings.geminiModel = $('set-gemini-model').value.trim() || 'gemini-2.5-flash'; appSettings.aiPrompt = $('set-ai-prompt').value.trim();
    try { localStorage.setItem('pf_bg', appSettings.bgImage || ''); } catch (e) { alert('배경사진이 너무 커서 이 기기에 저장하지 못했습니다.'); }
    saveSettingsDoc(); applyTheme(); renderCategoryTabs(); alert('설정이 저장되었습니다!'); routeTo('dashboard');
}

/* ---------------- 대시보드 ---------------- */
function updateYearDropdown() {
    const filter = $('year-filter'); const cur = filter.value; const years = new Set();
    state.portfolios.forEach(p => { const y = extractYear(p.date); if (y) years.add(y); });
    filter.innerHTML = '<option value="all">전체 연도 보기</option>' + Array.from(years).sort().reverse().map(y => `<option value="${y}">${y}년도 수업</option>`).join('');
    if (years.has(cur)) filter.value = cur;
}
function renderDashboard() {
    const list = $('portfolio-list');
    const filterYear = $('year-filter').value || 'all';
    const filtered = state.portfolios.filter(p => (filterYear === 'all' || extractYear(p.date) === filterYear) && (currentCategory === 'all' || p.category === currentCategory));
    if (filtered.length === 0) { list.innerHTML = ''; $('empty-state').classList.remove('hidden'); return; }
    $('empty-state').classList.add('hidden');
    list.innerHTML = filtered.map(item => {
        const seq = state.portfolios.length - state.portfolios.indexOf(item);
        const cat = item.category || 'general';
        const firstSub = (item.studentSubmissions || []).find(s => s.photos && s.photos[0]);
        const ref = (item.teacherPhotos && item.teacherPhotos[0]) || (firstSub && firstSub.photos[0]);
        const img = ref ? imgHtml(ref, 'h-40 w-full object-cover') : `<div class="h-40 bg-slate-100 flex items-center justify-center"><i class="fa-solid fa-image text-4xl text-slate-300"></i></div>`;
        return `<div class="relative bg-white rounded-xl shadow-md border border-slate-100 group transition-all duration-300 hover:shadow-xl hover:-translate-y-1 overflow-hidden"><div class="absolute top-0 left-0 text-white px-3 py-1 rounded-br-xl font-bold text-sm z-10 shadow-sm" style="background-color:${escapeHtml(appSettings.themeColor)}">#${seq}</div><div class="absolute top-0 right-0 text-white px-3 py-1 rounded-bl-xl font-bold text-xs z-10 shadow-sm" style="background-color:${escapeHtml(getCatColor(cat))}">${escapeHtml(getCatName(cat))}</div><div onclick="openClass('${item.id}')" class="cursor-pointer"><div class="relative h-40 overflow-hidden bg-slate-50">${img}</div><div class="p-5"><span class="text-xs font-bold text-slate-400"><i class="fa-regular fa-calendar mr-1"></i>${escapeHtml(formatDisplayDate(item.date))}</span><h3 class="font-bold text-lg text-slate-800 truncate mt-1">${escapeHtml(item.title)}</h3>${classMode(item) === 'upload' ? `<p class="text-sm font-semibold text-emerald-600 mt-3 bg-emerald-50 inline-block px-2 py-1 rounded-lg"><i class="fa-solid fa-users"></i> 학생 제출: ${countStudents(item)}명</p>` : `<p class="text-sm font-semibold text-indigo-700 mt-3 bg-indigo-50 inline-block px-2 py-1 rounded-lg"><i class="fa-solid ${MODE_INFO[classMode(item)].icon}"></i> ${MODE_INFO[classMode(item)].name} · 모둠 ${groupList(item).length}개</p>`}</div></div><button onclick="deletePortfolio('${item.id}')" class="absolute top-[4.5rem] right-2 bg-rose-500 text-white w-8 h-8 rounded-full shadow opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center hover:bg-rose-600 z-10 hover:scale-110"><i class="fa-solid fa-trash text-sm"></i></button></div>`;
    }).join('');
    hydrate(list);
}
function openClass(id) { state.selectedClassId = id; state.isGalleryMode = false; routeTo('portfolio-detail'); }

function openNewClassModal() { $('modal-new-class').classList.remove('hidden'); $('teacher-mobile-qr-panel').classList.add('hidden'); $('teacher-mobile-qr-close-btn').classList.remove('hidden'); }
function closeNewClassModal() { $('modal-new-class').classList.add('hidden'); }
function startTeacherFormDirect() { closeNewClassModal(); routeTo('teacher-input'); }
function showTeacherMobileQR() { $('teacher-qr-img').src = qrData(BASE_APP_URL + "?view=teacher_input"); $('teacher-mobile-qr-panel').classList.remove('hidden'); $('teacher-mobile-qr-close-btn').classList.add('hidden'); }

/* ---------------- 수업 등록 · 수정 · 삭제 ---------------- */
async function handleTeacherSubmit(e) {
    e.preventDefault();
    const subject = $('t-subject').value || '국어';
    const title = `[${subject}] ${$('t-title').value.trim()}`;
    if (state.portfolios.some(p => p.title === title) && !confirm('같은 제목의 수업이 이미 있습니다. 그래도 새로 등록할까요?')) return;
    const btn = e.submitter || document.querySelector('#teacher-form button[type=submit]');
    const orig = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin mr-2"></i>저장 중...';
    const photos = [...uploadFilesBase64];
    try {
        const F = FB.fs; const cref = F.doc(F.collection(FB.db, 'pf_classes'));
        await F.setDoc(cref, { closeAt: formCloseAt(), category: $('t-category').value, date: $('t-date').value, title, subject, objective: $('t-objective').value || '미입력', content: $('t-content').value || '미입력', method: $('t-method').value || '미입력', evalCriteria: $('t-eval-criteria').value || '', reqComment: $('t-req-comment').value, mode: $('t-mode').value || 'upload', groups: [], teacherPhotos: [], createdAt: Date.now() });
        if (photos.length) {
            const refs = await uploadPhotos(cref.id, photos, (i, n) => { btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-2"></i>사진 올리는 중 (${i}/${n})`; });
            await F.updateDoc(cref, { teacherPhotos: refs });
        }
        const madeMode = $('t-mode').value;
        $('teacher-form').reset();
        if (madeMode !== 'upload') {
            alert('등록 완료! 이제 학생들을 모둠에 넣어 주세요.');
            const wait = Date.now(); const go = () => { if (state.portfolios.some(p => p.id === cref.id)) { openClass(cref.id); setTimeout(openGroupSetup, 200); } else if (Date.now() - wait < 4000) setTimeout(go, 200); else routeTo('dashboard'); }; go();
        } else { alert('등록 완료!'); routeTo('dashboard'); }
    } catch (err) { alert('등록 실패: ' + fbErr(err)); }
    finally { btn.disabled = false; btn.innerHTML = orig; }
}

function openEditClassModal() {
    const item = getItem(); if (!item) return;
    const subj = item.subject || '';
    const prefix = subj ? `[${subj}] ` : '';
    const raw = item.title.indexOf(prefix) === 0 ? item.title.slice(prefix.length) : item.title;
    $('e-subject').value = subj || '기타';
    $('e-title').value = raw;
    $('e-date').value = formatDisplayDate(item.date);
    $('e-objective').value = item.objective === '미입력' ? '' : item.objective;
    $('e-content').value = item.content === '미입력' ? '' : item.content;
    $('e-method').value = item.method === '미입력' ? '' : item.method;
    $('e-eval-criteria').value = item.evalCriteria || '';
    $('e-req-comment').value = item.reqComment === 'false' ? 'false' : 'true';
    $('e-mode').value = classMode(item);
    $('modal-edit-class').classList.remove('hidden');
}
function closeEditClassModal() { $('modal-edit-class').classList.add('hidden'); }
async function saveClassEdit() {
    const item = getItem(); if (!item) return;
    const subject = $('e-subject').value.trim(); const raw = $('e-title').value.trim();
    if (!raw) { alert('수업 제목을 입력해 주세요.'); return; }
    const info = { title: subject ? `[${subject}] ${raw}` : raw, subject, date: $('e-date').value, objective: $('e-objective').value.trim() || '미입력', content: $('e-content').value.trim() || '미입력', method: $('e-method').value.trim() || '미입력', evalCriteria: $('e-eval-criteria').value.trim(), reqComment: $('e-req-comment').value, mode: $('e-mode').value };
    const btn = $('e-save-btn'); btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin mr-1"></i>저장 중...';
    try { await FB.fs.updateDoc(FB.fs.doc(FB.db, 'pf_classes', item.id), info); closeEditClassModal(); showToast('수업 정보가 수정되었습니다.'); }
    catch (e) { alert('수정 실패: ' + fbErr(e)); }
    finally { btn.disabled = false; btn.innerHTML = '수정 저장'; }
}

function deleteCurrentClass() { const it = getItem(); if (it) deletePortfolio(it.id); }
// 작은 펼침 메뉴 (⋯ 더보기, 사진 추가)
function closePopMenus() { document.querySelectorAll('.pop-menu').forEach(m => m.classList.add('hidden')); }
function togglePopMenu(ev, id) {
    ev.stopPropagation();
    const m = $(id), open = m.classList.contains('hidden');
    closePopMenus(); if (open) m.classList.remove('hidden');
}
document.addEventListener('click', e => { if (!e.target.closest('.pop-menu')) closePopMenus(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closePopMenus(); });
async function deletePortfolio(id) {
    const item = state.portfolios.find(p => p.id === id); if (!item) return;
    if (!confirm(`'${item.title}' 수업을 완전히 삭제할까요?\n학생 제출물 ${(item.studentSubmissions || []).length}건, 평어, 사진이 모두 지워지며 되돌릴 수 없습니다.`)) return;
    try {
        const F = FB.fs;
        const photoSnap = await F.getDocs(F.query(F.collection(FB.db, 'pf_photos'), F.where('cid', '==', id)));
        const refs = [F.doc(FB.db, 'pf_classes', id, 'roster', 'main')];
        (item.studentSubmissions || []).forEach(s => { refs.push(F.doc(FB.db, 'pf_classes', id, 'subs', s.id)); refs.push(F.doc(FB.db, 'pf_classes', id, 'evals', s.id)); refs.push(pinRef(id, s.id)); });
        photoSnap.docs.forEach(d => refs.push(d.ref));
        for (const c of ['chat', 'board', 'bkeys']) (await F.getDocs(F.collection(FB.db, 'pf_classes', id, c))).docs.forEach(d => refs.push(d.ref));
        for (let i = 0; i < refs.length; i += 400) { const b = F.writeBatch(FB.db); refs.slice(i, i + 400).forEach(r => b.delete(r)); await b.commit(); }
        await F.deleteDoc(F.doc(FB.db, 'pf_classes', id));
        showToast('삭제되었습니다.');
    } catch (e) { alert('삭제 실패: ' + fbErr(e)); }
}
function changePortfolioCategory(newCatId) {
    const item = getItem(); if (!item) return;
    $('detail-cat-select').style.backgroundColor = getCatColor(newCatId);
    FB.fs.updateDoc(FB.fs.doc(FB.db, 'pf_classes', item.id), { category: newCatId }).catch(e => alert(fbErr(e)));
}
function syncStudentData() { rebuildPortfolios(); renderDetail(); showToast('실시간으로 연결되어 있어 항상 최신 상태입니다.'); }

/* ---------------- 상세 · 갤러리 ---------------- */
function renderDetail() {
    const item = getItem(); if (!item) return;
    if ($('btn-qr-main')) $('btn-qr-main').style.backgroundColor = appSettings.themeColor || '#312e81';
    const qrSrc = qrData(BASE_APP_URL + "?view=student_submit&classId=" + encodeURIComponent(item.id));
    if ($('detail-qr') && $('detail-qr').getAttribute('src') !== qrSrc) $('detail-qr').src = qrSrc;
    renderClose(item); renderRosterStatus(item); placeStickyHead(); renderGroupPanelInDetail(item);
    const catSelect = $('detail-cat-select');
    catSelect.innerHTML = appSettings.categories.map(c => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)} ▼</option>`).join('');
    catSelect.value = item.category || 'general'; catSelect.style.backgroundColor = getCatColor(item.category || 'general');
    $('detail-date').innerText = formatDisplayDate(item.date);
    $('detail-subject').innerText = item.subject || '공통'; $('detail-subject').classList.toggle('hidden', !item.subject);
    $('detail-title').innerText = item.title; $('detail-objective').innerText = item.objective; $('detail-content').innerText = item.content; $('detail-method').innerText = item.method; $('detail-eval-criteria').innerText = item.evalCriteria || '미설정';
    $('detail-count').innerText = `학생 ${countStudents(item)}명 · 사진 ${(item.studentSubmissions || []).reduce((n, s) => n + s.photos.length, 0)}장`;
    renderGalleryGrid();
}
let galleryPhotos = [];
// 이름 비교용: [3학년 1반], 3번, 띄어쓰기 등을 빼고 글자만
function personKey(n) { return String(n || '').replace(/\[[^\]]*\]/g, '').replace(/\d+\s*(학년|반)/g, '').replace(/\d+\s*번/g, '').replace(/[^가-힣A-Za-z]/g, ''); }
function renderRosterStatus(item) {
    const box = $('detail-roster'); if (!box) return;
    const done = new Map();
    (item.studentSubmissions || []).forEach(s => { if (s.photos && s.photos.length) { const k = personKey(s.name); if (k) done.set(k, (done.get(k) || 0) + s.photos.length); } });
    if (!roster.length) { box.innerHTML = '<p class="col-span-full text-xs text-slate-400 py-3">설정(⚙️) → 학생 명부를 넣으면 누가 올렸는지 여기에 표시됩니다.</p>'; $('roster-done').innerText = ''; $('roster-extra').innerText = ''; return; }
    let n = 0; const keys = new Set();
    box.innerHTML = roster.map(s => {
        const k = personKey(s.name); keys.add(k); const c = done.get(k) || 0; if (c) n++;
        return c
            ? `<button onclick="openStudentFirstPhoto('${escapeHtml(k)}')" title="${escapeHtml(rosterLabel(s))} · 사진 ${c}장" class="truncate text-left text-xs font-bold px-1.5 py-1 rounded-md text-white hover:opacity-85" style="background:#10b981;box-shadow:none;border:0"><span class="opacity-80 mr-0.5">${s.no}</span>${escapeHtml(s.name)}</button>`
            : `<span title="${escapeHtml(rosterLabel(s))} · 아직 안 올림" class="truncate text-xs px-1.5 py-1 rounded-md bg-slate-100 text-slate-400"><span class="mr-0.5">${s.no}</span>${escapeHtml(s.name)}</span>`;
    }).join('');
    $('roster-done').innerText = `${n} / ${roster.length}명`;
    const extra = Array.from(done.keys()).filter(k => !keys.has(k)).length;
    $('roster-extra').innerText = extra ? `+ 명단 밖 ${extra}건(모둠 등)` : '';
}
function openStudentFirstPhoto(k) {
    const i = galleryPhotos.findIndex(p => p.type === 'student' && personKey(p.name) === k);
    if (i >= 0) openLightboxAt(i);
}
// 제목 상자를 위쪽 메뉴 바로 아래에 고정
function placeStickyHead() { const h = $('detail-head'), nav = $('main-nav'); if (h && nav) h.style.top = (nav.offsetHeight + 8) + 'px'; }
window.addEventListener('resize', () => { if (state.currentView === 'portfolio-detail') placeStickyHead(); });

/* ---------------- 사진 90° 돌리기 (선생님 기기) ---------------- */
let lightboxIdx = -1, rotating = false;
function rotateDataUrl(src) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
            const c = document.createElement('canvas'); c.width = img.height; c.height = img.width;
            const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
            x.translate(c.width / 2, c.height / 2); x.rotate(Math.PI / 2); x.drawImage(img, -img.width / 2, -img.height / 2);
            let out = '';
            for (const q of [0.85, 0.75, 0.65, 0.55]) { out = c.toDataURL('image/jpeg', q); if (out.length < 900000) break; }
            resolve(out);
        };
        img.onerror = () => reject(new Error('사진을 읽지 못했습니다.'));
        img.src = src;
    });
}
async function rotatePhotoRef(item, p) {
    if (!isFsRef(p.src)) { alert('예전 구글 시트 앱에서 올린 사진은 아직 돌릴 수 없어요.\n(예전 사진을 파이어베이스로 옮기면 돌릴 수 있습니다.)'); return null; }
    const data = await resolvePhoto(p.src); if (!data) throw new Error('사진을 불러오지 못했습니다.');
    const rotated = await rotateDataUrl(data);
    const F = FB.fs; const nref = F.doc(F.collection(FB.db, 'pf_photos'));
    await F.setDoc(nref, { cid: item.id, data: rotated, createdAt: Date.now() });
    photoCache.set(nref.id, rotated);
    const newRef = 'fs:' + nref.id;
    // 같은 자리에 새 사진으로 바꿔 끼움 → 학생 태블릿·TV에도 바로 돌아간 사진이 보임
    // 같은 사진을 함께 쓰는 작품(여러 학생 사진)도 모두 함께 바꿈
    const b = F.writeBatch(FB.db); let n = 0;
    if ((item.teacherPhotos || []).includes(p.src)) { b.update(F.doc(FB.db, 'pf_classes', item.id), { teacherPhotos: item.teacherPhotos.map(r => r === p.src ? newRef : r) }); n++; }
    (item.studentSubmissions || []).forEach(s => { if ((s.photos || []).includes(p.src)) { b.update(F.doc(FB.db, 'pf_classes', item.id, 'subs', s.id), { photos: s.photos.map(r => r === p.src ? newRef : r) }); n++; } });
    if (!n) throw new Error('작품을 찾지 못했습니다.');
    await b.commit();
    await deletePhotoDocs([p.src], 'force');
    return newRef;
}
async function rotateLightboxPhoto() {
    const p = galleryPhotos[lightboxIdx]; const item = getItem(); if (!p || !item || rotating) return;
    const btn = $('btn-rotate'); rotating = true; btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin mr-1.5"></i>돌리는 중...';
    try {
        const newRef = await rotatePhotoRef(item, p);
        if (newRef) {
            p.src = newRef; $('eval-photoUrl').value = newRef; if (lightboxTeacherRef) lightboxTeacherRef = newRef;
            const img = $('lightbox-img'); img.dataset.ref = newRef; img.src = photoCache.get(newRef.slice(3));
        }
    } catch (e) { alert('돌리기 실패: ' + fbErr(e)); }
    finally { rotating = false; btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-rotate-right mr-1.5"></i>90° 돌리기'; }
}
async function rotateFromCard(ev, gIdx) {
    ev.stopPropagation();
    const p = galleryPhotos[gIdx]; const item = getItem(); if (!p || !item || rotating) return;
    const b = ev.currentTarget; rotating = true; b.innerHTML = '<i class="fa-solid fa-spinner fa-spin text-xs"></i>';
    try { await rotatePhotoRef(item, p); } catch (e) { alert('돌리기 실패: ' + fbErr(e)); }
    finally { rotating = false; b.innerHTML = '<i class="fa-solid fa-rotate-right text-xs"></i>'; }
}
function renderGalleryGrid() {
    const item = getItem(); if (!item) return;
    const grid = $('detail-gallery-grid');
    const photos = [];
    (item.teacherPhotos || []).forEach((p, idx) => photos.push({ src: p, name: '교사 기록', comment: '', type: 'teacher', subId: '', pIdx: idx, eval: '', comp: [] }));
    (item.studentSubmissions || []).forEach(s => s.photos.forEach((p, pIdx) => photos.push({ src: p, name: s.name, comment: s.comment, type: 'student', subId: s.id, pIdx, eval: s.evaluation || '', comp: s.compliments || [], createdAt: s.createdAt })));
    galleryPhotos = photos;
    if (photos.length === 0) { grid.innerHTML = `<div class="col-span-full py-12 text-center text-slate-400 bg-slate-50 rounded-xl border border-dashed"><i class="fa-regular fa-images text-4xl mb-3 block"></i>등록된 사진이 없습니다.</div>`; return; }
    if ($('detail-sort-select').value === 'name') {
        photos.sort((a, b) => { if (a.type === 'teacher' && b.type !== 'teacher') return -1; if (b.type === 'teacher' && a.type !== 'teacher') return 1; return String(a.name).localeCompare(String(b.name), 'ko-KR', { numeric: true }); });
    }
    grid.innerHTML = photos.map((photo, gIdx) => {
        const del = state.isGalleryMode ? '' : `<button onclick="deleteIndiPhoto(event, ${gIdx})" class="absolute top-2 right-2 bg-rose-500 text-white w-8 h-8 rounded-full shadow opacity-0 group-hover:opacity-100 transition-opacity z-10 flex items-center justify-center hover:bg-rose-600 hover:scale-110"><i class="fa-solid fa-trash text-xs"></i></button>`;
        const edit = photo.type === 'student' && isTeacherDevice() ? `<button onclick="editSubFromCard(event, ${gIdx})" title="이름·소감 수정" class="absolute top-2 left-2 bg-amber-400 text-white w-8 h-8 rounded-full shadow z-10 flex items-center justify-center hover:bg-amber-500 hover:scale-110"><i class="fa-solid fa-pen text-xs"></i></button>` : '';
        const rot = isTeacherDevice() ? `<button onclick="rotateFromCard(event, ${gIdx})" title="90° 돌리기" class="absolute ${edit ? 'top-11' : 'top-2'} left-2 bg-white/90 text-slate-700 w-8 h-8 rounded-full shadow z-10 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity hover:bg-white hover:scale-110"><i class="fa-solid fa-rotate-right text-xs"></i></button>` : '';
        return `<div class="flex flex-col bg-white rounded-xl overflow-hidden border shadow-sm group relative">${del}${edit}${rot}<div class="aspect-[4/3] relative overflow-hidden bg-slate-100 cursor-pointer" onclick="openLightboxAt(${gIdx})">${imgHtml(photo.src, 'w-full h-full object-cover group-hover:scale-105 transition-transform duration-500')}</div><div class="p-3 text-center border-t border-slate-100 bg-white shadow-inner flex justify-center items-center gap-2"><i class="fa-solid ${photo.type === 'teacher' ? 'fa-chalkboard-user text-indigo-500' : 'fa-user text-emerald-500'}"></i><span class="font-bold text-sm text-slate-800">${escapeHtml(photo.name)}</span>${photo.eval && !state.isGalleryMode ? '<i class="fa-solid fa-check-circle text-emerald-500 text-xs" title="평가완료"></i>' : ''}${photo.comp.length > 0 ? `<span class="bg-rose-100 text-rose-600 text-[10px] px-1.5 rounded-full font-bold ml-1"><i class="fa-solid fa-heart text-[8px]"></i> ${photo.comp.length}</span>` : ''}</div></div>`;
    }).join('');
    hydrate(grid);
}

async function deleteIndiPhoto(event, gIdx) {
    event.stopPropagation(); if (state.isGalleryMode) return;
    const p = galleryPhotos[gIdx]; const item = getItem(); if (!p || !item) return;
    const F = FB.fs;
    try {
        if (p.type === 'teacher') {
            if (!confirm('이 교사 기록 사진을 삭제할까요?')) return;
            await F.updateDoc(F.doc(FB.db, 'pf_classes', item.id), { teacherPhotos: F.arrayRemove(p.src) });
            await deletePhotoDocs([p.src], { teacher: item.id });
        } else {
            const st = findSub(item, p.subId); if (!st) return;
            if (st.photos.length <= 1) {
                if (!confirm(`'${st.name}' 학생의 마지막 사진입니다. 삭제하면 이 학생의 제출물(소감·평어·칭찬)도 함께 삭제됩니다. 계속할까요?`)) return;
                await removeSubmission(item, st);
            } else {
                if (!confirm('이 사진을 삭제할까요?')) return;
                await F.updateDoc(F.doc(FB.db, 'pf_classes', item.id, 'subs', st.id), { photos: F.arrayRemove(p.src) });
                await deletePhotoDocs([p.src], { subId: st.id });
            }
        }
        closeLightbox(); showToast('삭제되었습니다.');
    } catch (e) { alert('삭제 실패: ' + fbErr(e)); }
}
async function removeSubmission(item, st) {
    const F = FB.fs;
    await F.deleteDoc(F.doc(FB.db, 'pf_classes', item.id, 'subs', st.id));
    await F.deleteDoc(F.doc(FB.db, 'pf_classes', item.id, 'evals', st.id)).catch(() => {});
    await F.deleteDoc(pinRef(item.id, st.id)).catch(() => {});
    await deletePhotoDocs(st.photos, { subId: st.id });
}
async function deleteWholeSubmission() {
    const item = getItem(); const st = findSub(item, lightboxSubId); if (!st) return;
    if (!confirm(`'${st.name}' 학생의 제출물(사진 ${st.photos.length}장, 소감, 평어, 칭찬)을 모두 삭제할까요?\n되돌릴 수 없습니다.`)) return;
    try { await removeSubmission(item, st); closeLightbox(); showToast('삭제되었습니다.'); } catch (e) { alert('삭제 실패: ' + fbErr(e)); }
}

/* ---------------- 확대 보기 · 칭찬 · 평가 ---------------- */
let currentZoom = 1, isDragging = false, startX, startY, translateX = 0, translateY = 0;
document.addEventListener('DOMContentLoaded', () => {
    const c = $('img-zoom-container');
    c.addEventListener('wheel', e => { e.preventDefault(); currentZoom = Math.min(Math.max(1, currentZoom + (e.deltaY < 0 ? 0.15 : -0.15)), 5); updateTransform(); }, { passive: false });
    c.addEventListener('mousedown', e => { isDragging = true; startX = e.clientX - translateX; startY = e.clientY - translateY; });
    window.addEventListener('mousemove', e => { if (!isDragging) return; translateX = e.clientX - startX; translateY = e.clientY - startY; updateTransform(); });
    window.addEventListener('mouseup', () => { isDragging = false; });
});
function updateTransform() { if (currentZoom === 1) { translateX = 0; translateY = 0; } $('lightbox-img').style.transform = `translate(${translateX}px, ${translateY}px) scale(${currentZoom})`; }

function openLightboxAt(i) {
    const p = galleryPhotos[i]; if (!p) return;
    lightboxSubId = p.type === 'student' ? p.subId : null; lightboxIdx = i;
    $('btn-rotate').classList.toggle('hidden', !isTeacherDevice());
    currentZoom = 1; translateX = 0; translateY = 0; updateTransform();
    const img = $('lightbox-img'); img.dataset.ref = p.src; img.src = PLACEHOLDER;
    resolvePhoto(p.src).then(d => { if (img.dataset.ref === p.src) img.src = d || BROKEN; });
    $('eval-photoUrl').value = p.src;
    lightboxTeacherRef = p.type === 'teacher' ? p.src : null;
    $('btn-sub-edit').classList.toggle('hidden', p.type !== 'student');
    $('btn-to-student').classList.toggle('hidden', !(p.type === 'teacher' && !state.isGalleryMode && !IS_STUDENT));
    $('btn-sub-edit-label').innerText = isTeacherDevice() ? '이름·소감 수정' : '내 작품 수정하기';
    const icon = p.type === 'teacher' ? 'fa-chalkboard-user text-indigo-500' : 'fa-user text-emerald-500';
    $('lightbox-name').innerHTML = `<i class="fa-solid ${icon} mr-2"></i>${escapeHtml(p.name)}`;
    $('lightbox-comment').innerText = p.type === 'teacher' ? '' : (p.comment || '작성된 소감이 없습니다.');
    const evalSection = $('eval-section'), compInput = $('compliment-input-area'), compList = $('compliment-list');
    compList.innerHTML = '';
    if (p.type === 'student') {
        const st = findSub(getItem(), p.subId);
        if (st) renderComplimentList(st);
        if (state.isGalleryMode) { evalSection.classList.add('hidden'); compInput.classList.remove('hidden'); }
        else { evalSection.classList.remove('hidden'); compInput.classList.add('hidden'); $('eval-textarea').value = st ? st.evaluation || '' : ''; }
    } else {
        evalSection.classList.add('hidden'); compInput.classList.add('hidden');
        compList.innerHTML = `<p class="text-xs text-slate-400 text-center">교사 기록용 사진입니다.</p>`;
    }
    $('modal-lightbox').classList.remove('hidden');
}
function closeLightbox() { lightboxSubId = null; lightboxTeacherRef = null; $('modal-lightbox').classList.add('hidden'); }
let lightboxTeacherRef = null;

/* ---------------- ✏️ 작품 수정 (선생님: 바로 / 학생: 비밀번호 확인) ---------------- */
/** 선생님 계정으로 로그인한 기기 (학생 제출 링크가 아닌 화면): 갤러리 화면에서도 비밀번호 없이 고침 */
function isTeacherDevice() { return !IS_STUDENT && !!state.user; }
/** 갤러리 카드의 ✏️ 버튼: 확대 보기를 거치지 않고 바로 이름·소감 고치기 */
function editSubFromCard(event, gIdx) {
    event.stopPropagation();
    const p = galleryPhotos[gIdx]; if (!p || p.type !== 'student') return;
    lightboxSubId = p.subId; openSubEditModal();
}
function openSubEditModal() {
    const st = findSub(getItem(), lightboxSubId); if (!st) return;
    const isStudent = !isTeacherDevice();
    if (isStudent && isClosed(getItem())) { alert('제출이 마감되어 고칠 수 없어요.\n선생님께 말씀드려 주세요.'); return; }
    if (isStudent && !st.hasPin) { alert('이 작품은 비밀번호 없이 올려서 직접 고칠 수 없어요.\n선생님께 수정을 부탁해 주세요.'); return; }
    $('sub-edit-title').innerText = isStudent ? '내 작품 수정하기' : '이름·소감 수정 (선생님)';
    $('sub-edit-name').value = String(st.name || '');
    $('sub-edit-comment').value = String(st.comment || '');
    editPhotos = (st.photos || []).map(ref => ({ ref })); renderEditPhotos();
    $('sub-edit-pin').value = '';
    $('sub-edit-pin-row').classList.toggle('hidden', !isStudent);
    $('sub-edit-pick').classList.toggle('hidden', isStudent || !roster.length);
    $('sub-edit-multi-hint').classList.toggle('hidden', isStudent);
    $('modal-edit-sub').classList.remove('hidden');
}
async function pickForSubEdit() {
    const cur = $('sub-edit-name').value.split(/\s*,\s*/).map(x => x.trim()).filter(Boolean);
    const r = await pickStudent('누구 작품인가요?', '함께 만든 학생을 모두 고르면 학생마다 한 작품씩 저장됩니다.', true, cur);
    if (r && r.length) $('sub-edit-name').value = r.map(x => x.label).join(', ');
}
// 작품 수정 창의 사진: { ref } = 이미 올린 사진, { data } = 새로 고른 사진
let editPhotos = [];
function renderEditPhotos() {
    const box = $('sub-edit-photos');
    box.innerHTML = editPhotos.map((p, i) => `<div class="relative aspect-square rounded-lg overflow-hidden bg-slate-100 border">${p.ref ? imgHtml(p.ref, 'w-full h-full object-cover') : `<img src="${p.data}" class="w-full h-full object-cover">`}${p.data ? '<span class="absolute bottom-0 left-0 right-0 text-[10px] text-center text-white bg-emerald-600/80">새 사진</span>' : ''}<button type="button" onclick="removeEditPhoto(${i})" title="이 사진 빼기" class="ep-del absolute top-1 right-1 w-6 h-6 rounded-full text-xs"><i class="fa-solid fa-xmark"></i></button></div>`).join('')
        || '<p class="col-span-4 text-xs text-rose-500">사진이 하나도 없어요. 아래에서 사진을 더해 주세요.</p>';
    hydrate(box);
}
function removeEditPhoto(i) { editPhotos.splice(i, 1); renderEditPhotos(); }
function addEditPhotos(input) {
    Array.from(input.files || []).forEach(file => resizeImage(file, d => { if (editPhotos.length < 20) { editPhotos.push({ data: d }); renderEditPhotos(); } else alert('사진은 20장까지 넣을 수 있어요.'); }));
    input.value = '';
}
function closeSubEditModal() { $('modal-edit-sub').classList.add('hidden'); }
async function saveSubEdit() {
    const item = getItem(); const st = findSub(item, lightboxSubId); if (!item || !st) return;
    const isStudent = !isTeacherDevice();
    const comment = $('sub-edit-comment').value, pin = $('sub-edit-pin').value.trim();
    const names = isStudent ? [$('sub-edit-name').value.trim()] : [...new Set($('sub-edit-name').value.split(/\s*,\s*/).map(x => x.trim()).filter(Boolean))];
    const name = names[0] || '';
    if (!name) { alert('이름을 입력해 주세요.'); return; }
    if (names.some(n => n.length > 40) || comment.length > 3000) { alert('이름은 40자, 소감은 3000자까지 쓸 수 있어요.'); return; }
    if (isStudent && !/^[0-9]{4,6}$/.test(pin)) { alert('비밀번호 숫자를 입력해 주세요.'); return; }
    if (!editPhotos.length) { alert('사진은 1장 이상 있어야 해요.'); return; }
    if (editPhotos.some(p => !p.ref && !p.data)) { alert('사진을 아직 읽는 중이에요. 잠시 뒤 다시 눌러 주세요.'); return; }
    const btn = $('sub-edit-save'); btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin mr-1"></i>저장 중...';
    const F = FB.fs; const sref = F.doc(FB.db, 'pf_classes', item.id, 'subs', st.id);
    try {
        const oldRefs = st.photos || [];
        const newData = editPhotos.filter(p => p.data);
        const h = isStudent ? await pinHash(pin) : '';
        // 새 사진이 있으면: 학생은 비밀번호부터 확인(틀리면 사진을 올리지 않음) → 사진 올리기
        if (isStudent && newData.length) await F.updateDoc(pinRef(item.id, st.id), await keyProof(h));
        let up = [];
        if (newData.length) up = await uploadPhotos(item.id, newData.map(p => p.data), (i, n) => { btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-1"></i>사진 보내는 중 (${i}/${n})`; });
        let k = 0; const photos = editPhotos.map(p => p.ref || up[k++]);
        const removed = oldRefs.filter(r => !photos.includes(r));
        if (isStudent) {
            // 비밀번호가 맞을 때만 보안 규칙이 함께 저장을 허락합니다 (비밀번호 문서 + 작품을 한 번에 저장)
            const b = F.writeBatch(FB.db);
            b.update(pinRef(item.id, st.id), await keyProof(h));
            b.update(sref, { name, comment, photos, editedAt: Date.now() });
            await b.commit();
        } else {
            // 여러 명: 첫 학생은 이 작품, 나머지 학생은 같은 사진으로 새 작품
            const b = F.writeBatch(FB.db); const now = Date.now();
            b.update(sref, { name, comment, photos, editedAt: now });
            names.slice(1).forEach((nm, i) => b.set(F.doc(F.collection(FB.db, 'pf_classes', item.id, 'subs')), { name: nm, comment, photos, ts: st.ts || nowText(), createdAt: (Number(st.createdAt) || now) + i + 1, compliments: [] }));
            await b.commit();
            if (removed.length) await deletePhotoDocs(removed, { subId: st.id }); // 다른 작품이 같이 쓰지 않는 사진만 지움
        }
        st.name = name; st.comment = comment; st.photos = photos;
        closeSubEditModal(); closeLightbox(); renderDetail(); showToast(names.length > 1 ? `${names.length}명의 작품으로 나눠 저장했습니다.` : '수정되었습니다.');
    } catch (e) {
        if (isStudent && /permission|not-found/i.test((e.code || '') + e.message)) alert('비밀번호가 맞지 않아요.');
        else alert('수정 실패: ' + fbErr(e));
    } finally { btn.disabled = false; btn.innerHTML = '수정 저장'; }
}

/* ---------------- 👤 교사 기록 사진 → 학생 작품으로 옮기기 (제출 인원에 포함) ---------------- */
async function convertTeacherPhoto() {
    const item = getItem(); const ref = lightboxTeacherRef; if (!item || !ref) return;
    const picks = await pickStudent('이 사진을 누구 작품으로 옮길까요?', '고른 학생마다 그 학생의 작품이 되고 제출 인원에 들어갑니다.', true);
    if (!picks || !picks.length) return;
    const name = picks.map(x => x.label).join(', ');
    const F = FB.fs; const b = F.writeBatch(FB.db); const now = Date.now();
    picks.forEach((x, i) => b.set(F.doc(F.collection(FB.db, 'pf_classes', item.id, 'subs')), { name: x.label.slice(0, 40), comment: '', photos: [ref], ts: nowText(), createdAt: now + i, compliments: [] }));
    b.update(F.doc(FB.db, 'pf_classes', item.id), { teacherPhotos: F.arrayRemove(ref) });
    try { await b.commit(); closeLightbox(); showToast(`${name} 학생 작품으로 옮겼습니다.`); }
    catch (e) { alert('옮기기 실패: ' + fbErr(e)); }
}
function refreshOpenLightbox() {
    if ($('modal-lightbox').classList.contains('hidden') || !lightboxSubId) return;
    const st = findSub(getItem(), lightboxSubId);
    if (!st) { closeLightbox(); return; }
    renderComplimentList(st);
}
function renderComplimentList(student) {
    const comps = student.compliments || [];
    $('compliment-list').innerHTML = comps.length === 0 ? `<p class="text-xs text-slate-400 text-center py-2 bg-white rounded">아직 칭찬글이 없습니다.</p>`
        : comps.map((c, i) => `<div class="bg-rose-50 px-3 py-2 rounded-lg text-sm shadow-sm border border-rose-100 flex items-start gap-2"><div class="flex-grow min-w-0"><span class="font-bold text-rose-600 mr-2">${escapeHtml(c.writer)}</span><span class="text-slate-700">${escapeHtml(c.text)}</span></div>${isTeacherDevice() ? `<button type="button" onclick="deleteCompliment(${i})" title="이 칭찬 지우기" class="comp-del shrink-0 w-6 h-6 rounded-full text-xs"><i class="fa-solid fa-xmark"></i></button>` : ''}</div>`).join('');
}
// 선생님만: 칭찬 한 줄 지우기
async function deleteCompliment(i) {
    const item = getItem(); const st = findSub(item, lightboxSubId); if (!item || !st) return;
    const c = (st.compliments || [])[i]; if (!c) return;
    if (!confirm(`이 칭찬을 지울까요?\n\n${c.writer}: ${c.text}`)) return;
    const rest = st.compliments.filter((x, k) => k !== i);
    try {
        await FB.fs.updateDoc(FB.fs.doc(FB.db, 'pf_classes', item.id, 'subs', st.id), { compliments: FB.fs.arrayRemove(c) }); // 그 사이 새로 달린 칭찬은 그대로 둠
        st.compliments = rest; renderComplimentList(st); showToast('칭찬을 지웠습니다.');
    } catch (e) { alert('지우기 실패: ' + fbErr(e)); }
}

async function saveEvaluation() {
    const item = getItem(); const st = findSub(item, lightboxSubId); if (!st) return;
    const text = $('eval-textarea').value;
    const btn = $('eval-save-btn'); btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin mr-2"></i>저장 중...'; btn.disabled = true;
    try { await FB.fs.setDoc(FB.fs.doc(FB.db, 'pf_classes', item.id, 'evals', st.id), { text, updatedAt: Date.now() }); showToast('평가가 저장되었습니다.'); }
    catch (e) { alert('저장 실패: ' + fbErr(e)); }
    finally { btn.innerHTML = '평가 저장'; btn.disabled = false; }
}

async function submitCompliment() {
    const writer = $('comp-writer').value.trim(), text = $('comp-text').value.trim();
    if (!writer || !text) { alert("이름과 칭찬 내용을 모두 적어주세요!"); return; }
    if (writer.length > 20 || text.length > 200) { alert('이름은 20자, 칭찬은 200자까지 쓸 수 있어요.'); return; }
    const item = getItem(); const st = findSub(item, lightboxSubId); if (!st) return;
    const btn = document.querySelector('#compliment-input-area button'); btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 저장중...'; btn.disabled = true;
    try {
        await FB.fs.updateDoc(FB.fs.doc(FB.db, 'pf_classes', item.id, 'subs', st.id), { compliments: FB.fs.arrayUnion({ writer, text, date: nowText(), at: Date.now() }) });
        $('comp-text').value = ''; alert("칭찬이 전달되었습니다!");
    } catch (e) { alert("오류가 발생했습니다: " + fbErr(e)); }
    finally { btn.innerHTML = '칭찬 남기기'; btn.disabled = false; }
}

/* ---------------- 학생 제출 · 교사 사진 추가 ---------------- */
async function handleStudentSubmit(e) {
    e.preventDefault(); if (isClosed(getItem())) { studentCloseUI(getItem()); alert('제출이 마감되었어요.'); return; }
    if (uploadFilesBase64.length === 0) { alert("사진 필수!"); return; }
    const name = getStudentName(); if (!name) { alert(roster.length ? '내 번호와 이름을 골라 주세요.' : '이름을 적어 주세요.'); return; }
    const pin = String($('s-pin').value || '').trim();
    if (pin && !/^[0-9]{4}$/.test(pin)) { alert('수정용 비밀번호는 숫자 4자리로 적어 주세요. (적지 않아도 제출할 수 있어요)'); return; }
    const btn = $('student-submit-btn'); btn.disabled = true;
    try {
        const cid = SERVER_CLASS_ID;
        const refs = await uploadPhotos(cid, [...uploadFilesBase64], (i, n) => { btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-2"></i>사진 보내는 중 (${i}/${n})`; });
        const F = FB.fs; const b = F.writeBatch(FB.db); const now = Date.now(); const h = pin ? await pinHash(pin) : '';
        // 모둠 작품: 함께 만든 친구마다 같은 사진으로 한 작품씩 (각자 포트폴리오에 나옴)
        [name, ...studentFriends.filter(x => x !== name)].forEach((nm, i) => {
            const sref = F.doc(F.collection(FB.db, 'pf_classes', cid, 'subs'));
            const sub = { name: nm.slice(0, 40), comment: $('s-comment').value.slice(0, 3000), photos: refs, ts: nowText(), createdAt: now + i, compliments: [] };
            if (pin) { b.set(sref, { ...sub, hasPin: true }); b.set(pinRef(cid, sref.id), { p: h }); }
            else b.set(sref, sub);
        });
        await b.commit();
        uploadFilesBase64 = []; studentFriends = [];
        $('student-form-wrap').classList.add('hidden'); $('student-done').classList.remove('hidden');
    } catch (err) { alert(isClosed(getItem()) ? '보내는 동안 마감 시각이 지나 제출하지 못했어요. 선생님께 말씀드려 주세요.' : "전송 실패: " + fbErr(err)); }
    finally { btn.innerHTML = '결과물 제출하기'; btn.disabled = false; }
}
function studentSubmitAgain() {
    $('student-form').reset(); $('s-preview-container').innerHTML = ''; studentFriends = []; renderStudentNameSelect();
    $('student-form-wrap').classList.remove('hidden'); $('student-done').classList.add('hidden'); studentCloseUI(getItem());
    state.isGalleryMode = false; routeTo('student-submit');
}
async function handleTeacherAppendSubmit(e) {
    e.preventDefault(); if (uploadFilesBase64.length === 0) { alert("사진 필수!"); return; }
    const item = getItem(); if (!item) { alert('수업을 찾을 수 없습니다.'); return; }
    const btn = $('teacher-append-btn'); btn.disabled = true;
    try {
        const names = String($('ta-student-name').value || '').split(/\s*,\s*/).map(x => x.trim().slice(0, 40)).filter(Boolean);
        const onBehalf = names.join(', ');
        const refs = await uploadPhotos(item.id, [...uploadFilesBase64], (i, n) => { btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-2"></i>사진 올리는 중 (${i}/${n})`; });
        const F = FB.fs;
        if (names.length) {
            const b = F.writeBatch(FB.db); const now = Date.now();
            names.forEach((nm, i) => b.set(F.doc(F.collection(FB.db, 'pf_classes', item.id, 'subs')), { name: nm, comment: '', photos: refs, ts: nowText(), createdAt: now + i, compliments: [] }));
            await b.commit();
        }
        else await F.updateDoc(F.doc(FB.db, 'pf_classes', item.id), { teacherPhotos: F.arrayUnion(...refs) });
        uploadFilesBase64 = []; $('ta-preview-container').innerHTML = ''; $('ta-student-name').value = '';
        if (appendFromPC) { appendFromPC = false; showToast(onBehalf ? `'${onBehalf}' 학생 작품으로 올렸습니다.` : '사진을 추가했습니다.'); state.isGalleryMode = false; routeTo('portfolio-detail'); }
        else alert(onBehalf ? `'${onBehalf}' 학생 작품으로 올렸습니다! PC 화면에도 바로 나타납니다.` : '사진 추가 완료! PC 화면에도 바로 나타납니다.');
    } catch (err) { alert("전송 실패: " + fbErr(err)); }
    finally { btn.innerHTML = '사진 추가하기'; btn.disabled = false; }
}

/* ---------------- 📦 이름 붙은 사진 한꺼번에 올리기 (파일 이름 → 명부 학생 자동 분류) ---------------- */
let bulkFiles = []; // { file, name, data, labels: ['6번 김철수', ...], ai: ''|'wait'|'reading'|'done'|'fail', manual }
let bulkMode = localStorage.getItem('pf_bulk_mode') === 'ai' ? 'ai' : 'file', bulkAIRunning = false;
function normName(s) { return String(s || '').replace(/[^0-9A-Za-z가-힣]/g, '').toLowerCase(); }
// 파일 이름에서 명부 학생 찾기: 이름 전체 → 이름(성 빼고) → 번호
function matchFileToRoster(fname) {
    const base = String(fname).replace(/\.[^.]+$/, '');
    const n = normName(base);
    let hit = roster.filter(s => n.includes(normName(s.name)));
    // 긴 이름 안에 짧은 이름이 들어 있는 경우(예: 김가 / 김가나) 짧은 쪽 빼기
    hit = hit.filter(s => !hit.some(o => o !== s && normName(o.name).length > normName(s.name).length && normName(o.name).includes(normName(s.name))));
    if (!hit.length) {
        const given = roster.filter(s => normName(s.name).length >= 3 && normName(s.name).slice(1).length >= 2 && n.includes(normName(s.name).slice(1)));
        if (given.length === 1) hit = given;
    }
    if (!hit.length) {
        const g = rosterInfo.grade, c = rosterInfo.cls; let no = null, m;
        if (g && c && (m = n.match(new RegExp('^' + g + c + '(\\d{2})')))) no = Number(m[1]);
        else if ((m = base.match(/(\d{1,2})\s*번/))) no = Number(m[1]);
        else if ((m = base.match(/^\s*(\d{1,2})(?!\d)/))) no = Number(m[1]);
        const s = no != null && roster.find(r => r.no === no); if (s) hit = [s];
    }
    return hit.sort((a, b) => a.no - b.no).map(rosterLabel);
}
function bulkPin(label) {
    const s = roster.find(r => rosterLabel(r) === label);
    const g = String($('bulk-grade').value || '').trim(), c = String($('bulk-cls').value || '').trim();
    return s && g && c ? g + c + String(s.no).padStart(2, '0') : '';
}
function openBulk() {
    const item = getItem(); if (!item) return;
    if (!roster.length) { alert('먼저 설정(⚙️) → 학생 명부를 넣어 주세요. 파일 이름을 명부와 맞춰 봅니다.'); return; }
    bulkFiles = []; $('bulk-grade').value = rosterInfo.grade; $('bulk-cls').value = rosterInfo.cls;
    if (bulkMode === 'ai' && !appSettings.geminiApiKey) bulkMode = 'file';
    renderBulk(); $('modal-bulk').classList.remove('hidden');
}
function closeBulk() { $('modal-bulk').classList.add('hidden'); bulkFiles = []; }
function addBulkFiles(input) {
    Array.from(input.files || []).forEach(file => {
        const f = { file, name: file.name, data: '', labels: bulkMode === 'ai' ? [] : matchFileToRoster(file.name), ai: bulkMode === 'ai' ? 'wait' : '' };
        bulkFiles.push(f);
        resizeImage(file, dataUrl => { f.data = dataUrl; renderBulk(); if (f.ai === 'wait') runBulkAI(); });
    });
    input.value = ''; renderBulk();
}
async function bulkChange(i) {
    const f = bulkFiles[i]; if (!f) return;
    const r = await pickStudent('이 사진은 누구 작품인가요?', f.name + ' — 함께 만든 작품이면 모두 고르세요.', true, f.labels);
    if (r) { f.labels = r.map(x => x.label); f.manual = true; if (f.ai === 'wait' || f.ai === 'reading') f.ai = 'done'; renderBulk(); }
}
// 찾는 방법 고르기: 파일 이름 / 사진 속 이름(AI)
function setBulkMode(m) {
    if (m === 'ai' && !appSettings.geminiApiKey) { alert('사진 속 이름을 읽으려면 설정(⚙️)에 Gemini API 키가 있어야 합니다.'); return; }
    bulkMode = m; localStorage.setItem('pf_bulk_mode', m);
    bulkFiles.forEach(f => {
        if (f.manual) return; // 선생님이 직접 고른 것은 그대로
        if (m === 'file') { f.labels = matchFileToRoster(f.name); f.ai = ''; }
        else { f.labels = []; f.ai = 'wait'; }
    });
    renderBulk(); if (m === 'ai') runBulkAI();
}
// 사진 한 장을 Gemini에게 보여 주고 명부 번호를 받음
async function readNameInPhoto(dataUrl) {
    const m = String(dataUrl).match(/^data:([^;]+);base64,(.*)$/); if (!m) return [];
    const list = roster.map(s => s.no + ' ' + s.name).join(', ');
    const text = '이 사진은 초등학생의 작품(그림·글·활동지)이야. 사진 속에 손글씨나 글자로 적힌 학생 이름(또는 번호)을 찾아서, 아래 우리 반 명부에서 그 학생의 번호를 골라 줘. '
        + '성을 빼고 이름만 쓴 경우, 글씨가 조금 틀린 경우도 가장 알맞은 학생을 골라. 여러 명의 이름이 있으면 모두 골라. 이름이 안 보이거나 명부에 없으면 빈 배열로 답해. '
        + '설명 없이 JSON 한 줄로만 답해. 예: {"nos":[6]} 또는 {"nos":[]}\n\n[명부] ' + list;
    const json = await callGemini([{ text }, { inline_data: { mime_type: m[1], data: m[2] } }]);
    const c = json.candidates && json.candidates[0];
    const out = c && c.content && c.content.parts ? c.content.parts.map(p => p.text || '').join('') : '';
    const j = out.match(/\{[\s\S]*\}/); let nos = [];
    try { nos = (JSON.parse(j ? j[0] : '{}').nos || []).map(Number); } catch (e) { nos = (out.match(/\d+/g) || []).map(Number); }
    return [...new Set(nos)].map(no => roster.find(s => s.no === no)).filter(Boolean).sort((a, b) => a.no - b.no).map(rosterLabel);
}
async function runBulkAI() {
    if (bulkAIRunning) return; bulkAIRunning = true;
    try {
        for (;;) {
            if ($('modal-bulk').classList.contains('hidden') || bulkMode !== 'ai') break;
            const f = bulkFiles.find(x => x.ai === 'wait' && x.data); if (!f) break;
            f.ai = 'reading'; renderBulk();
            aiWaitNotice = (sec, why) => { f.wait = `${why} — ${sec}초 뒤 이어서`; renderBulk(); };
            try {
                const labels = await readNameInPhoto(f.data);
                if (f.ai !== 'reading' || f.manual) continue; // 그 사이 선생님이 직접 골랐거나 방법을 바꿈
                f.labels = labels.length ? labels : matchFileToRoster(f.name); // 사진에서 못 읽으면 파일 이름으로 한 번 더
                f.ai = labels.length ? 'done' : 'fail';
            } catch (e) {
                f.ai = 'fail'; f.labels = matchFileToRoster(f.name);
                if (e.dayFull || /API key|키/i.test(e.message)) { alert('사진 속 이름 읽기를 멈췄습니다.\n' + e.message + '\n못 읽은 사진은 파일 이름으로 찾거나 직접 골라 주세요.'); bulkFiles.forEach(x => { if (x.ai === 'wait') { x.ai = 'fail'; x.labels = matchFileToRoster(x.name); } }); break; }
            } finally { f.wait = ''; aiWaitNotice = null; renderBulk(); }
        }
    } finally { bulkAIRunning = false; renderBulk(); }
}
function bulkRemove(i) { bulkFiles.splice(i, 1); renderBulk(); }
function renderBulk() {
    const item = getItem();
    const done = new Set((item ? item.studentSubmissions || [] : []).map(s => personKey(s.name)));
    $('bulk-mode-file').classList.toggle('on', bulkMode === 'file'); $('bulk-mode-ai').classList.toggle('on', bulkMode === 'ai');
    const ex = bulkPin(roster[0] ? rosterLabel(roster[0]) : '');
    $('bulk-pin-ex').innerText = ex ? `예: ${roster[0].no}번 → ${ex}` : '학년과 반을 넣으면 비밀번호가 자동으로 정해집니다. (비우면 비밀번호 없이 올림)';
    $('bulk-list').innerHTML = bulkFiles.map((f, i) => `<div class="flex items-center gap-3 border rounded-xl p-2 ${f.labels.length ? 'bg-white' : 'bg-rose-50 border-rose-200'}">
        <div class="w-14 h-14 rounded-lg bg-slate-100 overflow-hidden shrink-0">${f.data ? `<img src="${f.data}" class="w-full h-full object-cover">` : '<i class="fa-solid fa-spinner fa-spin text-slate-400 m-5"></i>'}</div>
        <div class="min-w-0 flex-grow"><div class="text-xs text-slate-400 truncate">${escapeHtml(f.name)}${f.ai === 'done' && !f.manual ? ' · <span class="text-purple-600">사진에서 읽음</span>' : f.ai === 'fail' && !f.manual ? ' · <span class="text-amber-600">사진에서 못 읽음' + (f.labels.length ? ', 파일 이름으로 찾음' : '') + '</span>' : ''}</div>
            ${f.ai === 'wait' || f.ai === 'reading' ? `<div class="text-sm font-bold text-purple-700"><i class="fa-solid fa-spinner fa-spin mr-1"></i>${f.ai === 'reading' ? (f.wait || 'AI가 사진 속 이름을 읽는 중…') : '읽을 차례를 기다리는 중'}</div>` : `<div class="text-sm font-bold ${f.labels.length ? 'text-slate-800' : 'text-rose-600'}">${f.labels.length ? f.labels.map(l => escapeHtml(l) + (done.has(personKey(l)) ? ' <span class="text-[11px] font-normal text-amber-600">(이미 올린 작품 있음 · 새 작품으로 더함)</span>' : '')).join(', ') : '명부에서 못 찾았어요 — 학생을 골라 주세요'}</div>`}</div>
        <button type="button" onclick="bulkChange(${i})" class="pick-open shrink-0 text-xs font-bold px-3 py-1.5 rounded-lg">${f.labels.length ? '바꾸기' : '고르기'}</button>
        <button type="button" onclick="bulkRemove(${i})" title="빼기" class="comp-del shrink-0 w-7 h-7 rounded-full"><i class="fa-solid fa-xmark"></i></button>
    </div>`).join('');
    const ok = bulkFiles.filter(f => f.labels.length), miss = bulkFiles.length - ok.length;
    const people = new Set(ok.flatMap(f => f.labels));
    $('bulk-summary').innerText = bulkFiles.length ? `사진 ${bulkFiles.length}장 → 학생 ${people.size}명` + (miss ? ` · 못 찾은 사진 ${miss}장은 빼고 올립니다` : '') : '';
    const reading = bulkFiles.filter(f => f.ai === 'wait' || f.ai === 'reading').length;
    if (reading) $('bulk-summary').innerText = `AI가 사진 속 이름을 읽는 중… 남은 사진 ${reading}장`;
    $('bulk-go').disabled = !ok.length || reading > 0 || bulkFiles.some(f => !f.data);
}
async function uploadBulk() {
    const item = getItem(); if (!item) return;
    const ok = bulkFiles.filter(f => f.labels.length && f.data); if (!ok.length) return;
    const btn = $('bulk-go'); btn.disabled = true;
    const g = String($('bulk-grade').value || '').trim(), c = String($('bulk-cls').value || '').trim();
    try {
        // 학년·반은 다음에도 쓰도록 명부에 저장
        if (g !== rosterInfo.grade || c !== rosterInfo.cls) { await FB.fs.setDoc(FB.fs.doc(FB.db, 'pf_roster', 'main'), { grade: g, cls: c }, { merge: true }); setRosterInfo({ grade: g, cls: c }); }
        // 같은 학생(들) 사진끼리 한 작품으로 묶기
        const groups = new Map();
        ok.forEach(f => { const k = f.labels.join('|'); if (!groups.has(k)) groups.set(k, { labels: f.labels, files: [] }); groups.get(k).files.push(f); });
        const F = FB.fs; let made = 0, n = 0; const total = ok.length;
        for (const grp of groups.values()) {
            const refs = await uploadPhotos(item.id, grp.files.slice(0, 20).map(f => f.data), () => { n++; btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-1"></i>사진 보내는 중 (${Math.min(n, total)}/${total})`; });
            const b = F.writeBatch(FB.db); const now = Date.now();
            for (let i = 0; i < grp.labels.length; i++) {
                const label = grp.labels[i], pin = bulkPin(label);
                const sref = F.doc(F.collection(FB.db, 'pf_classes', item.id, 'subs'));
                const sub = { name: label.slice(0, 40), comment: '', photos: refs, ts: nowText(), createdAt: now + i, compliments: [] };
                if (pin) { b.set(sref, { ...sub, hasPin: true }); b.set(pinRef(item.id, sref.id), { p: await pinHash(pin) }); }
                else b.set(sref, sub);
                made++;
            }
            await b.commit();
        }
        closeBulk(); showToast(`학생 작품 ${made}개를 올렸습니다.`);
    } catch (e) { alert('올리기 실패: ' + fbErr(e) + '\n올라간 작품은 그대로 두고, 남은 사진만 다시 올려 주세요.'); }
    finally { btn.innerHTML = '올리기'; renderBulk(); }
}

// PC에서 바로 '학생 대신 올리기' 화면 열기
let appendFromPC = false;
function openTeacherAppendPC() {
    const item = getItem(); if (!item) return;
    appendFromPC = true;
    $('teacher-append-target-title').innerText = '📌 대상 수업: ' + item.title;
    routeTo('teacher-append');
    $('ta-student-name').focus();
}

/* ---------------- QR ---------------- */
function openQRModal(type) {
    const item = getItem(); if (!item) { alert("수업 정보를 찾을 수 없습니다."); return; }
    let viewName;
    if (type === 'teacher') {
        viewName = 'teacher_append';
        $('qr-modal-title').innerHTML = "<i class='fa-solid fa-user-tie text-amber-500 mr-2'></i>교사 사진 추가 QR";
        $('qr-modal-desc').innerText = "스마트폰으로 스캔해 선생님 계정으로 로그인하면 사진을 바로 추가할 수 있습니다.";
        state.isGalleryMode = false;
    } else {
        viewName = 'student_submit';
        $('qr-modal-title').innerHTML = "<i class='fa-solid fa-user-graduate text-emerald-500 mr-2'></i>학생모드 QR (제출/감상)";
        $('qr-modal-desc').innerText = "학생들이 스캔하여 제출/감상할 수 있으며, 화면은 학생 감상모드로 변합니다.";
        state.isGalleryMode = true;
    }
    routeTo('portfolio-detail');
    const targetUrl = BASE_APP_URL + "?view=" + viewName + "&classId=" + encodeURIComponent(item.id);
    $('qr-modal-img').src = qrData(targetUrl);
    qrModalTitle = { sub: type === 'teacher' ? '📷 선생님 사진 추가' : [formatDisplayDate(item.date), item.subject].filter(Boolean).join(' · ') + ' — QR을 찍어 작품을 올리고 감상해요', title: item.title || '' };
    $('qr-modal-url').innerText = targetUrl;
    $('modal-qr-display').classList.remove('hidden');
}
/* ---------------- 🔳 QR 모아보기: 1년 동안 만든 수업의 학생 QR을 한 화면에 ---------------- */
function studentQRUrl(id) { return BASE_APP_URL + "?view=student_submit&classId=" + encodeURIComponent(id); }
function qrImg(url, size) { return qrData(url); }
function openQRBook() {
    const years = Array.from(new Set(state.portfolios.map(p => extractYear(p.date)).filter(Boolean))).sort().reverse();
    const sel = $('qrbook-year'), cur = sel.value || (years.includes(String(new Date().getFullYear())) ? String(new Date().getFullYear()) : 'all');
    sel.innerHTML = '<option value="all">전체 연도</option>' + years.map(y => `<option value="${y}">${y}년</option>`).join('');
    sel.value = years.includes(cur) ? cur : 'all';
    renderQRBook(); $('modal-qrbook').classList.remove('hidden');
}
function closeQRBook() { $('modal-qrbook').classList.add('hidden'); }
function renderQRBook() {
    const y = $('qrbook-year').value || 'all', q = String($('qrbook-search').value || '').replace(/\s+/g, '').toLowerCase(), old = $('qrbook-order').value === 'old';
    const list = state.portfolios.filter(p => (y === 'all' || extractYear(p.date) === y) && (!q || String(p.title || '').replace(/\s+/g, '').toLowerCase().includes(q)))
        .sort((a, b) => (old ? 1 : -1) * (String(a.date || '').localeCompare(String(b.date || '')) || ((a.createdAt || 0) - (b.createdAt || 0))));
    $('qrbook-count').innerText = `(${list.length}개 수업)`;
    if (!list.length) { $('qrbook-list').innerHTML = '<p class="text-center text-slate-400 py-16">아직 만든 수업이 없어요.</p>'; return; }
    // 달마다 묶어서 보여 줌
    let html = '', month = null;
    list.forEach(p => {
        const m = String(p.date || '').slice(0, 7);
        if (m !== month) {
            if (month !== null) html += '</div>';
            const [yy, mm] = m.split('-');
            html += `<h4 class="font-bold text-slate-700 mt-2 mb-3">${mm ? `${yy}년 ${Number(mm)}월` : '날짜 없음'}</h4><div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4 mb-6">`;
            month = m;
        }
        const url = studentQRUrl(p.id), n = countStudents(p);
        html += `<div class="bg-white rounded-2xl border border-slate-200 shadow-sm p-3 flex flex-col">
            <button type="button" onclick="openQRBookFull('${p.id}')" title="크게 띄우기" class="block w-full aspect-square bg-white rounded-xl border border-slate-100 overflow-hidden hover:ring-4 hover:ring-indigo-200"><img src="${qrImg(url, 220)}" alt="QR" loading="lazy" class="w-full h-full object-contain"></button>
            <div class="mt-2 flex flex-wrap items-center gap-1 text-[11px]"><span class="bg-indigo-50 text-indigo-700 font-bold px-2 py-0.5 rounded-full">${escapeHtml(formatDisplayDate(p.date))}</span>${p.subject ? `<span class="bg-blue-50 text-blue-700 font-bold px-2 py-0.5 rounded-full">${escapeHtml(p.subject)}</span>` : ''}</div>
            <div class="font-bold text-sm text-slate-800 mt-1 break-keep leading-snug flex-grow">${escapeHtml(p.title || '(제목 없음)')}</div>
            <div class="flex items-center justify-between mt-2 text-xs"><span class="text-slate-400">${n}명 제출</span><button type="button" onclick="closeQRBook(); state.selectedClassId='${p.id}'; state.isGalleryMode=false; routeTo('portfolio-detail')" class="text-indigo-600 font-bold hover:underline">수업 열기 <i class="fa-solid fa-arrow-right"></i></button></div>
        </div>`;
    });
    $('qrbook-list').innerHTML = html + '</div>';
}
function closeQRModal() { $('modal-qr-display').classList.add('hidden'); }
// 크게 띄운 QR 위에 수업 제목 표시 (title: { sub, title })
let qrModalTitle = null;
function openFullQR(src, t) {
    $('full-qr-img').src = src;
    $('full-qr-sub').innerText = (t && t.sub) || ''; $('full-qr-title').innerText = (t && t.title) || '';
    $('full-qr-head').classList.toggle('hidden', !(t && (t.title || t.sub)));
    $('modal-qr-fullscreen').classList.remove('hidden');
}
function openQRBookFull(id) {
    const p = state.portfolios.find(x => x.id === id); if (!p) return;
    openFullQR(qrImg(studentQRUrl(id), 600), { sub: [formatDisplayDate(p.date), p.subject].filter(Boolean).join(' · ') + ' — QR을 찍어 작품을 올리고 감상해요', title: p.title || '' });
}
function closeFullQR() { $('modal-qr-fullscreen').classList.add('hidden'); }
function copyQRUrl() { copyText($('qr-modal-url').innerText, () => alert("링크 주소가 복사되었습니다!")); }
function copyText(text, done) {
    const fallback = () => { const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); done(); } catch (e) { alert('복사에 실패했습니다.'); } document.body.removeChild(ta); };
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(done).catch(fallback); else fallback();
}

/* ---------------- Gemini AI 평어 ---------------- */
function getComplimentsText(student) { return (student.compliments || []).map(c => String(c.text || '').trim()).filter(Boolean).join(' / '); }
async function photoPart(ref) {
    try {
        let src = await resolvePhoto(ref);
        if (!src) return null;
        if (src.indexOf('data:') !== 0) { // 예전 드라이브 사진: 가능하면 읽어서 보냄 (막히면 글만 보냄)
            const r = await fetch(src); if (!r.ok) return null;
            const blob = await r.blob();
            src = await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => res(null); fr.readAsDataURL(blob); });
            if (!src) return null;
        }
        const m = src.match(/^data:([^;]+);base64,(.*)$/);
        return m ? { inline_data: { mime_type: m[1], data: m[2] } } : null;
    } catch (e) { return null; }
}
/* 평어 모양 맞추기: AI가 여러 예시·설명·마크다운을 함께 쓴 경우 → 예시 1의 평어 문장만 */
const EVAL_RULES = "\n\n[작성 규칙 — 꼭 지켜 줘]\n- 평어는 딱 하나만 써. 제목, 번호, '예시 1·옵션' 같은 여러 안, 앞뒤 설명, 팁, 따옴표, 마크다운 기호(**, #, >) 없이 평어 문장만 써.\n- 학부모님이 읽는 글이야. 모든 문장을 '~했습니다', '~입니다', '~돋보였습니다'처럼 정중한 존댓말로 끝내. '~함', '~임', '~음'으로 끝내지 마.\n- 학생 이름은 쓰지 말고, 활동에서 잘한 점을 구체적으로 칭찬해 줘.";
function cleanEvalText(t) {
    t = String(t || '').replace(/\r/g, '').trim(); if (!t) return '';
    const hdr = /^[ \t]*(?:#+\s*|\*\*\s*|\[)*\s*\[?\s*(?:(?:평어|작성)\s*)?(?:예시|옵션|버전|안|Option)\s*\d|^[ \t]*#+\s*\d\.|^[ \t]*\*\*\s*\d\./gm;
    const ms = [...t.matchAll(hdr)];
    if (ms.length) { const s = ms[0].index, e = ms.length > 1 ? ms[1].index : t.length; t = t.slice(s, e); const k = t.indexOf('\n'); t = k >= 0 ? t.slice(k + 1) : ''; }
    const out = [];
    for (const ln of t.split('\n')) {
        let x = ln.trim();
        if (!x || /^[-*_ ]{3,}$/.test(x)) continue;
        if (/^(#|\*\*\[|\[)/.test(x) && x.length < 80 && !/(니다|함|임|음)\.?\s*$/.test(x)) continue;
        if (!x.startsWith('>') && x.length < 220 && /(평어입니다|드립니다|드려요|활용해 보세요|활용하시|참고하세요|참고해 주세요|사용하실 수|작성한 (교사용 )?평어|바탕으로 (작성|구성)|제안해 드|정리해 드|아래와 같|다음과 같)/.test(x)) continue;
        if (/^[*_\s]*\[?\s*(팁|Tip|TIP|참고|💡|작성 포인트|포인트|작성 의도|해설|활용 팁|선생님께)/.test(x) || /^\*[^*\s].*[^*\s]\*$/.test(x)) break;
        x = x.replace(/^>\s*/, '').replace(/^[*-]\s+/, '').replace(/\*\*/g, '').replace(/^\[[^\]]{0,30}\]\s*/, '').replace(/^["“]|["”]$/g, '');
        if (out.length && /^[*\s]*\*\*\s*선택\s*[B-Z2-9]/.test(ln.trim())) break;
        x = x.replace(/^(?:평어\s*)?(?:예시|옵션|버전|선택)\s*[\dA-Z]+\s*(?:\([^)]*\))?\s*[:：.]?\s*/, '');
        if (!x || (x.length < 60 && /[:：]$/.test(x))) continue;
        out.push(x);
    }
    // 앞뒤에 붙은 안내 문장 빼기 ("~하실 때는 …", "수정하여 사용하시면 …")
    const sents = out.join(' ').replace(/^["“'](.*)["”']$/, '$1').split(/(?<=[.!?])\s+/);
    return sents.filter(x => !/(기재하실|사용하시면|수정하여 사용|활용하시|참고하시|선택하여|필요에 따라)/.test(x)).join(' ').trim();
}
function isPoliteEval(t) { return /(니다|세요|어요|예요)[.!]?\s*$/.test(String(t || '').trim()); }
async function generateAIEvaluation(photoRef, comment, item, compText) {
    if (!appSettings.geminiApiKey) throw new Error("API 키가 없습니다. 설정에서 입력해주세요.");
    let text = appSettings.aiPrompt + EVAL_RULES + "\n\n[수업 목표]: " + item.objective + "\n[수업 내용]: " + item.content + " (평가기준: " + item.evalCriteria + ")\n[학생 소감]: " + comment;
    if (compText) text += "\n[친구들의 한 줄 칭찬]: " + compText + "\n(학생 소감과 친구들의 칭찬 내용도 함께 참고하여 평어를 작성해 줘.)";
    const parts = [{ text }];
    const img = photoRef ? await photoPart(photoRef) : null;
    if (img) parts.push(img);
    const json = await callGemini(parts);
    const c = json.candidates && json.candidates[0];
    if (c && c.content && c.content.parts) return cleanEvalText(c.content.parts.map(p => p.text || '').join(''));
    return "AI 응답을 생성하지 못했습니다.";
}
/* 지금까지 쓴 평어 정리: 예시 1만 남기고, '~함' 말투는 AI로 존댓말로 (원래 글은 before 칸에 보관) */
async function politeEval(t) {
    const json = await callGemini([{ text: "다음은 초등학교 선생님이 쓴 평어야. 학부모님이 읽기 좋은 정중한 존댓말('~했습니다', '~입니다')로 바꿔 줘. 내용은 더하거나 빼지 말고, 문장 끝과 표현만 자연스럽게 고쳐. 바꾼 평어 문장만 써 (설명·제목·따옴표·마크다운 없이).\n\n" + t }]);
    const c = json.candidates && json.candidates[0];
    const r = c && c.content && c.content.parts ? cleanEvalText(c.content.parts.map(p => p.text || '').join('')) : '';
    if (!r || r.length < t.length * 0.6 || r.length > t.length * 1.8) throw new Error('AI가 평어를 제대로 바꾸지 못했습니다.');
    return r;
}
async function tidyAllEvaluations() {
    const list = [];
    state.portfolios.forEach(p => (p.studentSubmissions || []).forEach(s => { const t = String(s.evaluation || '').trim(); if (t) list.push({ p, s, t, c: cleanEvalText(t) }); }));
    const needAI = list.filter(x => x.c && !isPoliteEval(x.c));
    const shape = list.filter(x => x.c !== x.t && (!x.c || isPoliteEval(x.c))); // 빈 칸('💡 평어 작성 필요' 등)은 비워 두면 'AI 평어 채우기'가 새로 씀
    if (!needAI.length && !shape.length) { alert('정리할 평어가 없습니다. 모두 깔끔한 존댓말이에요.'); return; }
    if (needAI.length && !appSettings.geminiApiKey) { alert('존댓말로 바꾸려면 위에 Gemini API 키를 먼저 넣어 주세요.'); return; }
    if (!confirm(`평어 ${list.length}개를 살펴봤어요.\n· 모양만 정리(예시 1만 남김): ${shape.length}개\n· 존댓말로 바꾸기(AI): ${needAI.length}개\n\n원래 글은 따로 보관됩니다. 시작할까요?`)) return;
    const btn = $('btn-tidy-evals'), info = $('tidy-evals-info'); const orig = btn.innerHTML; btn.disabled = true;
    const F = FB.fs; let done = 0, stopMsg = '';
    const save = (x, text) => F.setDoc(F.doc(FB.db, 'pf_classes', x.p.id, 'evals', x.s.id), { text, before: x.t, updatedAt: Date.now() }, { merge: true }).then(() => { x.s.evaluation = text; });
    try {
        for (const x of shape) { await save(x, x.c); done++; info.innerText = `정리 중… ${done}개`; }
        for (let i = 0; i < needAI.length; i++) {
            const x = needAI[i];
            btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-1"></i>존댓말로 (${i + 1}/${needAI.length})`;
            aiWaitNotice = (sec, why) => { btn.innerHTML = `${why} — ${sec}초`; };
            try { await save(x, await politeEval(x.c)); done++; }
            catch (e) { if (e.dayFull) { stopMsg = e.message; break; } if (/API key|키/i.test(e.message)) { stopMsg = e.message; break; } }
            info.innerText = `정리 ${done}개 완료 · 존댓말 ${i + 1}/${needAI.length}`;
        }
    } catch (e) { stopMsg = fbErr(e); }
    aiWaitNotice = null; btn.innerHTML = orig; btn.disabled = false;
    info.innerText = `정리 ${done}개 완료.` + (stopMsg ? ' 남은 평어는 다시 누르면 이어서 합니다.' : '');
    alert(`평어 ${done}개를 정리했습니다.` + (stopMsg ? '\n\n' + stopMsg + '\n다시 누르면 남은 평어부터 이어서 합니다.' : ''));
}
/* 무료 한도 대응: 1분 한도·서버 혼잡이면 기다렸다 같은 모델로 다시, 하루 한도면 다음 모델로 (모델마다 한도가 따로 있음) */
const AI_FALLBACK_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
const aiDayFull = new Set(JSON.parse(sessionStorage.getItem('pf_ai_dayfull_' + new Date().toDateString()) || '[]'));
const aiNoModel = new Set(); // 이 키로 쓸 수 없는 모델
let aiWaitNotice = null; // (초, 사유) => 화면에 기다리는 중 표시
function aiModels() { return Array.from(new Set([appSettings.geminiModel || 'gemini-2.5-flash'].concat(AI_FALLBACK_MODELS))); }
async function callGemini(parts) {
    let lastMsg = '';
    for (const model of aiModels()) {
        if (aiDayFull.has(model) || aiNoModel.has(model)) continue;
        for (let tries = 0; ; tries++) {
            const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(appSettings.geminiApiKey)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ parts }] }) });
            const json = await res.json().catch(() => ({}));
            if (res.ok && !json.error) return json;
            const msg = (json.error && json.error.message) || ('오류 ' + res.status); lastMsg = msg;
            const info = JSON.stringify(json.error || {});
            if (res.status === 404 || /not found|not supported/i.test(msg)) { aiNoModel.add(model); break; } // 이 키로 쓸 수 없는 모델 → 다음 모델
            if (res.status === 429 && /PerDay|per day|daily/i.test(info + msg)) { aiDayFull.add(model); sessionStorage.setItem('pf_ai_dayfull_' + new Date().toDateString(), JSON.stringify(Array.from(aiDayFull))); break; }
            if ((res.status === 429 || res.status === 503 || res.status === 500) && tries < 4) {
                const m = info.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);
                const sec = Math.min(70, Math.max(5, m ? Math.ceil(Number(m[1])) + 2 : 20 * (tries + 1)));
                for (let s = sec; s > 0; s--) { if (aiWaitNotice) aiWaitNotice(s, res.status === 429 ? '1분 사용 한도' : 'AI 서버 혼잡'); await new Promise(r => setTimeout(r, 1000)); }
                continue;
            }
            throw new Error(msg); // 키 오류 등 기다려도 안 되는 오류
        }
    }
    const err = new Error('오늘 쓸 수 있는 무료 사용량을 모든 모델에서 다 썼습니다. 내일(오후 5시쯤 이후) 다시 누르면 남은 학생부터 이어서 씁니다.' + (lastMsg ? '\n(마지막 메시지: ' + lastMsg.slice(0, 120) + ')' : ''));
    err.dayFull = true; throw err;
}
async function generateSingleAIEval() {
    if (!appSettings.geminiApiKey) { alert("설정(⚙️) 메뉴에서 Gemini API 키를 입력해주세요!"); return; }
    const item = getItem(); const st = findSub(item, lightboxSubId); if (!st) return;
    const btn = $('btn-ai-single'); const orig = btn.innerHTML; btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-1"></i>작성중...`; btn.disabled = true;
    aiWaitNotice = (s, why) => { btn.innerHTML = `${why} — ${s}초`; };
    try { $('eval-textarea').value = await generateAIEvaluation($('eval-photoUrl').value, String(st.comment || ''), item, getComplimentsText(st)); }
    catch (e) { alert("AI 응답 실패: " + e.message); }
    finally { aiWaitNotice = null; btn.innerHTML = orig; btn.disabled = false; }
}
async function fillMissingAIEvaluations() {
    if (!appSettings.geminiApiKey) { alert("설정(⚙️) 메뉴에서 발급받으신 Gemini API 키를 먼저 입력해주세요!"); routeTo('settings'); return; }
    const item = getItem(); if (!item || !item.studentSubmissions.length) { alert("제출한 학생이 없습니다."); return; }
    const missing = item.studentSubmissions.filter(s => s.photos.length > 0 && !String(s.evaluation || '').trim());
    if (!missing.length) { alert("누락된 평어가 없습니다! 모든 학생의 평어가 작성되어 있습니다."); return; }
    const btn = $('btn-fill-ai'); const orig = btn.innerHTML; btn.disabled = true; let ok = 0, stopMsg = '';
    for (let i = 0; i < missing.length; i++) {
        const st = missing[i]; btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-2"></i>작성중(${i + 1}/${missing.length})...`;
        aiWaitNotice = (s, why) => { btn.innerHTML = `<i class="fa-solid fa-hourglass-half mr-2"></i>${why} — ${s}초 뒤 이어서 (${i + 1}/${missing.length})`; };
        try {
            const t = await generateAIEvaluation(st.photos[0], String(st.comment || ''), item, getComplimentsText(st));
            await FB.fs.setDoc(FB.fs.doc(FB.db, 'pf_classes', item.id, 'evals', st.id), { text: t, updatedAt: Date.now() });
            ok++;
        } catch (err) { stopMsg = err.dayFull ? err.message : `'${st.name}' 에러: \n${err.message || err}`; break; }
    }
    aiWaitNotice = null;
    btn.innerHTML = orig; btn.disabled = false;
    const left = missing.length - ok;
    alert(`총 ${ok}명의 평어가 저장되었습니다!` + (left ? `\n남은 학생 ${left}명은 다시 누르면 이어서 씁니다.` : '') + (stopMsg ? '\n\n' + stopMsg : ''));
}

/* ---------------- 평어 표 ---------------- */
let evalTableRows = [];
function getSortedEvalRows() {
    const item = getItem(); if (!item) return [];
    const map = {};
    (item.studentSubmissions || []).forEach(s => {
        if (!s.photos || !s.photos.length) return;
        const name = String(s.name || '').trim(); if (!name) return;
        const key = name.replace(/\s+/g, ''); const ev = String(s.evaluation || '').trim();
        if (!map[key]) map[key] = { name, evals: [] };
        if (ev && map[key].evals.indexOf(ev) === -1) map[key].evals.push(ev);
    });
    return Object.keys(map).map(k => ({ name: map[k].name, evaluation: map[k].evals.join(' ') })).sort((a, b) => a.name.localeCompare(b.name, 'ko-KR', { numeric: true }));
}
function openEvalTableModal() {
    const item = getItem(); if (!item) return;
    evalTableRows = getSortedEvalRows();
    if (!evalTableRows.length) { alert('제출한 학생이 없습니다.'); return; }
    $('eval-table-title').innerText = item.title + ' - 평어 표';
    $('eval-table-body').innerHTML = evalTableRows.map(r => `<tr><td class="border p-2 font-bold text-center align-top">${escapeHtml(r.name)}</td><td class="border p-2 whitespace-pre-wrap ${r.evaluation ? '' : 'text-rose-400'}">${r.evaluation ? escapeHtml(r.evaluation) : '(평어 없음)'}</td></tr>`).join('');
    $('modal-eval-table').classList.remove('hidden');
}
function closeEvalTableModal() { $('modal-eval-table').classList.add('hidden'); }
function cleanCell(s) { let t = String(s || '').replace(/[\t\r\n]+/g, ' ').trim(); if (t.indexOf('"') !== -1) t = '"' + t.replace(/"/g, '""') + '"'; return t; }
function copyEvalTable() {
    const lines = []; if ($('eval-copy-header').checked) lines.push('이름\t평어');
    evalTableRows.forEach(r => lines.push(cleanCell(r.name) + '\t' + cleanCell(r.evaluation)));
    copyText(lines.join('\n'), () => showToast('복사 완료! 구글 시트에 Ctrl+V 하세요.'));
}

/* ---------------- 학생별 모아보기 ---------------- */
async function openStudentArchiveModal() {
    const pick = await pickStudent('누구의 포트폴리오를 모아볼까요?', '학기 동안 올린 작품을 한 번에 모아 봅니다. 소감·평어·칭찬은 다음 화면에서 넣고 뺄 수 있어요.');
    if (!pick) return;
    const studentName = pick.name;
    const q = studentName.replace(/\s+/g, '').toLowerCase();
    const archive = [];
    state.portfolios.slice().sort((a, b) => String(a.date).localeCompare(String(b.date))).forEach(p => {
        (p.studentSubmissions || []).forEach(s => {
            const n = String(s.name || '').replace(/\s+/g, '').toLowerCase();
            if (n && n.indexOf(q) !== -1 && s.photos.length) archive.push({ classTitle: p.title, subject: p.subject || '공통', date: p.date, photos: s.photos, comment: s.comment, evaluation: s.evaluation, compliments: s.compliments });
        });
    });
    if (!archive.length) { alert(`'${studentName}' 학생이 제출한 작품이나 기록을 찾지 못했습니다.`); return; }
    archiveData = { studentName, archive };
    ['arc-comment', 'arc-eval', 'arc-comps'].forEach(id => { $(id).checked = true; }); // 기본: 모두 포함
    renderArchive();
    $('modal-student-archive').classList.remove('hidden');
}
// 학생 개인 포트폴리오 그리기 (체크한 내용만)
let archiveData = null;
function renderArchive() {
    if (!archiveData) return;
    const { studentName, archive } = archiveData;
    const incComment = $('arc-comment').checked, incEval = $('arc-eval').checked, incComps = $('arc-comps').checked;
    $('archive-modal-title').innerText = `${studentName} 학생 개인 포트폴리오`;
    const head = `<div class="archive-head bg-white p-4 rounded-2xl border-2 border-indigo-100 shadow-sm text-center"><h2 class="text-xl font-bold text-slate-800">${escapeHtml(studentName)} 학생 개인 포트폴리오</h2><p class="text-sm text-slate-500">총 <b>${archive.length}개</b>의 수업 활동 기록입니다.</p></div>`;
    const cards = archive.map((it, idx) => {
        // 사진: 1장은 크게, 2장은 나란히, 3장 이상은 4칸 (넘치는 사진은 +N장)
        const ph = it.photos.slice(0, 4), more = it.photos.length - ph.length;
        const n = ph.length >= 3 ? 4 : ph.length;
        const cls = n === 1 ? 'w-full h-72 object-contain bg-slate-50 rounded-xl border border-slate-200' : n === 2 ? 'w-full h-72 object-contain bg-slate-50 rounded-xl border border-slate-200' : 'w-full h-36 object-cover rounded-xl border border-slate-200';
        const photos = `<div class="ac-photos n${n} grid ${n === 1 ? 'grid-cols-1' : 'grid-cols-2'} gap-2">${ph.map(r => imgHtml(r, cls)).join('')}</div>${more > 0 ? `<p class="text-[11px] text-slate-400 mt-1">+ 사진 ${more}장 더</p>` : ''}`;
        const cs = (it.compliments || []).filter(c => c && c.text);
        const comps = incComps && cs.length ? `<div class="bg-rose-50 p-2.5 rounded-xl border border-rose-100"><h5 class="text-xs font-bold text-rose-600 mb-1"><i class="fa-solid fa-heart mr-1"></i>친구들의 칭찬</h5><p class="text-xs text-slate-700">${cs.slice(0, 4).map(c => `<b>${escapeHtml(c.writer || '친구')}</b> ${escapeHtml(c.text)}`).join(' · ')}${cs.length > 4 ? ` 외 ${cs.length - 4}개` : ''}</p></div>` : '';
        const ev = cleanEvalText(it.evaluation);
        return `<div class="print-card bg-white p-5 rounded-2xl border border-slate-200 shadow-md">
<div class="flex justify-between items-center border-b pb-2 mb-3 gap-2"><div class="min-w-0"><span class="bg-indigo-100 text-indigo-800 text-xs font-bold px-2 py-0.5 rounded-full mr-1">${escapeHtml(it.subject)}</span><b class="text-base text-slate-800">${idx + 1}. ${escapeHtml(it.classTitle)}</b></div><span class="text-xs font-semibold text-slate-400 shrink-0"><i class="fa-regular fa-calendar mr-1"></i>${escapeHtml(formatDisplayDate(it.date))}</span></div>
${(() => {
    const texts = (incComment ? `<div class="bg-slate-50 p-2.5 rounded-xl border border-slate-100"><h4 class="text-xs font-bold text-slate-600 mb-1"><i class="fa-solid fa-quote-left mr-1"></i>학생 소감</h4><p class="text-sm text-slate-700 whitespace-pre-wrap">${escapeHtml(String(it.comment || '').trim() || '소감이 작성되지 않았습니다.')}</p></div>` : '')
        + (incEval ? `<div class="bg-indigo-50/70 p-2.5 rounded-xl border border-indigo-100"><h4 class="text-xs font-bold text-indigo-800 mb-1"><i class="fa-solid fa-pen-nib mr-1"></i>선생님 평어</h4><p class="text-sm text-indigo-950 leading-relaxed">${escapeHtml(ev || '작성된 평어가 없습니다.')}</p></div>` : '')
        + comps;
    // 글을 모두 빼면 사진만 넓게
    return texts ? `<div class="grid grid-cols-1 sm:grid-cols-[55%_1fr] gap-4"><div>${photos}</div><div class="ac-text space-y-2.5 min-w-0">${texts}</div></div>` : `<div>${photos}</div>`;
})()}
</div>`;
    });
    // A4 한 장에 작품 2개씩 (첫 장은 제목과 함께)
    let html = '';
    for (let i = 0; i < cards.length; i += 2) html += `<div class="print-page space-y-5${i === 0 ? ' has-head' : ''}">${i === 0 ? head : ''}${cards.slice(i, i + 2).join('')}</div>`;
    const box = $('archive-modal-content'); box.innerHTML = html; hydrate(box);
}
function closeStudentArchiveModal() { $('modal-student-archive').classList.add('hidden'); }

/* ---------------- 백업 · 옮겨오기 ---------------- */
function exportBackup() {
    const data = {
        app: 'edu-portfolio', format: 1, exportedAt: new Date().toISOString(),
        settings: { title: appSettings.title, themeColor: appSettings.themeColor, categories: appSettings.categories, aiPrompt: appSettings.aiPrompt, geminiModel: appSettings.geminiModel },
        portfolios: state.portfolios.map(p => ({ title: p.title, category: p.category, reqComment: p.reqComment, date: p.date, subject: p.subject, objective: p.objective, content: p.content, method: p.method, evalCriteria: p.evalCriteria, teacherPhotos: p.teacherPhotos, studentSubmissions: p.studentSubmissions.map(s => ({ name: s.name, comment: s.comment, timestamp: s.timestamp, evaluation: s.evaluation, photos: s.photos, compliments: s.compliments })) }))
    };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' }));
    a.download = '수업포트폴리오_백업_' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    showToast('백업 파일을 내려받았습니다. (사진 원본은 클라우드에 그대로 있습니다)');
}

async function importBackup(input) {
    const file = input.files && input.files[0]; input.value = '';
    if (!file) return;
    let data;
    try { data = JSON.parse(await file.text()); } catch (e) { alert('JSON 파일을 읽지 못했습니다.'); return; }
    if (!data || data.app !== 'edu-portfolio' || !Array.isArray(data.portfolios)) { alert('스마트 수업 포트폴리오 내보내기 파일이 아닙니다.'); return; }
    const exist = new Set(state.portfolios.map(p => p.title));
    const todo = data.portfolios.filter(p => p.title && !exist.has(p.title));
    const subN = todo.reduce((n, p) => n + (p.studentSubmissions || []).filter(s => (s.photos || []).length).length, 0);
    if (!confirm(`수업 ${todo.length}개, 학생 제출 ${subN}건을 가져옵니다.\n(이미 같은 제목이 있는 수업 ${data.portfolios.length - todo.length}개는 건너뜁니다.)\n사진이 모두 지워진 제출물은 가져오지 않습니다.`)) return;
    const btn = $('btn-import'); const orig = btn.innerHTML; btn.disabled = true;
    try {
        const F = FB.fs;
        if (data.settings && Array.isArray(data.settings.categories) && data.settings.categories.length) {
            const ids = new Set(appSettings.categories.map(c => c.id));
            data.settings.categories.forEach(c => { if (c && c.id && !ids.has(c.id)) appSettings.categories.push({ id: c.id, name: c.name, color: c.color }); });
            if (data.settings.aiPrompt && appSettings.aiPrompt === defaultSettings.aiPrompt) appSettings.aiPrompt = data.settings.aiPrompt;
            await saveSettingsDoc(); renderCategoryTabs(); renderCategoryOptions();
        }
        let done = 0;
        for (const p of todo) {
            btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-1"></i>가져오는 중 (${++done}/${todo.length})`;
            const cref = F.doc(F.collection(FB.db, 'pf_classes'));
            const batch = F.writeBatch(FB.db);
            const base = Date.parse(p.date) || Date.now();
            batch.set(cref, { category: p.category || 'general', date: formatDisplayDate(p.date) || '', title: String(p.title), subject: p.subject || '', objective: p.objective || '', content: p.content || '', method: p.method || '', evalCriteria: p.evalCriteria || '', reqComment: p.reqComment === 'false' ? 'false' : 'true', teacherPhotos: (p.teacherPhotos || []).filter(u => /^https?:/.test(u)), createdAt: base });
            (p.studentSubmissions || []).forEach((s, i) => {
                const photos = (s.photos || []).filter(u => /^https?:/.test(u));
                if (!photos.length) return;
                const sref = F.doc(F.collection(FB.db, 'pf_classes', cref.id, 'subs'));
                const parsed = Date.parse(String(s.timestamp || '').replace(/\. /g, '-').replace(/\.$/, ''));
                batch.set(sref, { name: String(s.name || '').slice(0, 40), comment: String(s.comment || ''), photos, ts: String(s.timestamp || ''), createdAt: isNaN(parsed) ? base + i : parsed, compliments: Array.isArray(s.compliments) ? s.compliments.filter(c => c && c.text).map((c, k) => ({ writer: String(c.writer || ''), text: String(c.text || ''), date: String(c.date || ''), at: base + i * 1000 + k })) : [] });
                if (String(s.evaluation || '').trim()) batch.set(F.doc(FB.db, 'pf_classes', cref.id, 'evals', sref.id), { text: String(s.evaluation), updatedAt: Date.now() });
            });
            await batch.commit();
        }
        alert(`가져오기 완료! 수업 ${todo.length}개`);
        routeTo('dashboard');
    } catch (e) { alert('가져오기 실패: ' + fbErr(e)); }
    finally { btn.disabled = false; btn.innerHTML = orig; }
}
