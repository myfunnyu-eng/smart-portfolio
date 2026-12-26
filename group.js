/* =====================================================================
 * 모둠 수업 (group.js)
 *  - 수업 유형: upload(결과물 올리기) · chat(모둠 토의) · board(모둠 발표자료)
 *  - 모둠 설정: 학생 이름을 끌어다 모둠 상자에 넣기 / 칭찬밭에서 가져오기
 *  - 모둠 토의: 모둠별 채팅 (사진·링크 첨부)
 *  - 모둠 발표자료: 모둠별 흰 보드 (글·펜·직선·사진·동영상 링크)
 * 저장 위치
 *  pf_classes/{수업}            mode, groups: [{ id, name, color, members: ['6번 김철수', ...] }]
 *  pf_classes/{수업}/chat/{id}  { g, name, text, photo, link, at }
 *  pf_classes/{수업}/board/{id} { g, t, x, y, w, h, c, s, text, pts, ref, url, by, at }
 * ===================================================================== */
const GROUP_COLORS = ['#ffb3b3', '#ffd59e', '#fff09e', '#b9f0b0', '#a8e0ff', '#c9b8ff', '#ffc2ea', '#c7d0d8', '#ffcfa8', '#b8f0e6', '#e3c6ff', '#d9e8a8'];
const MODE_INFO = {
    upload: { name: '결과물 올리기', icon: 'fa-images' },
    chat: { name: '모둠 토의', icon: 'fa-comments' },
    board: { name: '모둠 발표자료', icon: 'fa-chalkboard' }
};
function classMode(item) { return item && (item.mode === 'chat' || item.mode === 'board') ? item.mode : 'upload'; }
function groupList(item) { return (item && Array.isArray(item.groups) ? item.groups : []).filter(g => g && g.id); }
function findGroupOf(item, label) {
    const k = personKey(label);
    return groupList(item).find(g => (g.members || []).some(m => m === label || personKey(m) === k)) || null;
}
function newGroupId() { return 'g' + Math.random().toString(36).slice(2, 8); }
function makeGroupsN(n, keep) {
    return Array.from({ length: n }, (_, k) => keep && keep[k] ? { ...keep[k], name: keep[k].name || (k + 1) + '모둠' } : { id: newGroupId(), name: (k + 1) + '모둠', color: GROUP_COLORS[k % GROUP_COLORS.length], members: [] });
}
function textColorFor(bg) { return '#1f2937'; }

/* ---------------- 수업 만들기: 유형 고르기 ---------------- */
function selectClassMode(m, prefix) {
    const p = prefix || 't';
    $(p + '-mode').value = m;
    document.querySelectorAll(`[data-mode-btn="${p}"]`).forEach(b => b.classList.toggle('on', b.dataset.mode === m));
    const hint = $(p + '-mode-hint');
    if (hint) hint.innerText = m === 'upload' ? '학생이 QR로 들어와 사진·소감을 올리고 친구 작품에 칭찬을 남겨요. (지금까지 쓰던 방식)'
        : m === 'chat' ? '모둠마다 채팅방이 열려요. 사진·링크를 붙이며 이야기를 나눠요. 수업을 만든 뒤 모둠을 정해 주세요.'
            : '모둠마다 흰 보드가 열려요. 글·그림·선·사진·동영상 링크를 자유롭게 놓아 발표자료를 함께 만들어요. 수업을 만든 뒤 모둠을 정해 주세요.';
}

/* ---------------- 수업 화면: 모둠 패널 ---------------- */
function renderGroupPanelInDetail(item) {
    const mode = classMode(item);
    const wrap = $('detail-gallery-wrap'), box = $('detail-groups');
    if (!wrap || !box) return;
    wrap.classList.toggle('hidden', mode !== 'upload');
    box.classList.toggle('hidden', mode === 'upload');
    if (mode === 'upload') return;
    const groups = groupList(item);
    const all = new Set(roster.map(rosterLabel)); groups.forEach(g => (g.members || []).forEach(m => all.delete(m)));
    box.innerHTML = `
      <div class="flex flex-wrap items-center justify-between gap-3 mb-4">
        <h3 class="text-xl font-bold text-slate-800"><i class="fa-solid ${MODE_INFO[mode].icon} text-indigo-600 mr-2"></i>${MODE_INFO[mode].name} <span class="text-sm text-slate-400 font-normal ml-1">모둠 ${groups.length}개</span></h3>
        <div class="flex gap-2">
          ${IS_STUDENT ? '' : `<button onclick="openGroupSetup()" class="grp-btn font-bold px-4 py-2 rounded-xl text-sm"><i class="fa-solid fa-people-group mr-1"></i>모둠 정하기</button>`}
        </div>
      </div>
      ${groups.length ? '' : `<div class="text-center py-12 text-slate-400"><i class="fa-solid fa-people-group text-4xl mb-3"></i><p>아직 모둠이 없어요. <b>[모둠 정하기]</b>로 학생들을 모둠에 넣어 주세요.</p></div>`}
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        ${groups.map(g => `
          <div class="rounded-2xl p-4 border-2" style="border-color:${g.color};background:${g.color}22">
            <div class="flex items-center justify-between mb-2">
              <span class="grp-name-chip font-bold px-3 py-1 rounded-full text-sm" style="background:${g.color}">${escapeHtml(g.name)}</span>
              <span class="text-xs text-slate-500">${(g.members || []).length}명</span>
            </div>
            <p class="text-sm text-slate-700 min-h-[2.5rem]">${(g.members || []).map(m => escapeHtml(m)).join(', ') || '<span class="text-slate-400">학생 없음</span>'}</p>
            <button onclick="openGroupRoom('${g.id}')" class="grp-btn mt-3 w-full font-bold py-2 rounded-xl text-sm"><i class="fa-solid ${MODE_INFO[mode].icon} mr-1"></i>${mode === 'chat' ? '채팅방 들어가기' : '보드 열기'}</button>
          </div>`).join('')}
      </div>
      ${groups.length && all.size ? `<p class="text-xs text-amber-600 mt-4">아직 모둠이 없는 학생: ${[...all].map(escapeHtml).join(', ')}</p>` : ''}`;
}

/* ---------------- 모둠 정하기 (끌어다 놓기 · 눌러서 옮기기) ---------------- */
let gsGroups = [], gsSel = null; // gsSel: 지금 고른 학생 이름표
function openGroupSetup() {
    const item = getItem(); if (!item) return;
    if (!roster.length) { alert('먼저 설정(⚙️) → 학생 명부를 넣어 주세요.'); return; }
    gsGroups = JSON.parse(JSON.stringify(groupList(item)));
    if (!gsGroups.length) gsGroups = makeGroupsN(6);
    gsSel = null; renderGroupSetup(); $('modal-groups').classList.remove('hidden');
}
function closeGroupSetup() { $('modal-groups').classList.add('hidden'); }
function renderGroupSetup() {
    $('gs-count').innerHTML = Array.from({ length: 11 }, (_, k) => k + 2).map(n => `<option value="${n}" ${n === gsGroups.length ? 'selected' : ''}>${n}개</option>`).join('');
    const used = new Set(gsGroups.flatMap(g => g.members));
    const pool = roster.map(rosterLabel).filter(l => !used.has(l));
    const chip = l => `<span draggable="true" ondragstart="gsDragStart(event)" data-label="${escapeHtml(l)}" onclick="gsTap(event)" class="gs-chip ${gsSel === l ? 'sel' : ''}">${escapeHtml(l)}</span>`;
    $('gs-pool').innerHTML = pool.map(chip).join('') || '<span class="text-xs text-slate-400">모든 학생이 모둠에 들어갔어요 👍</span>';
    $('gs-groups').innerHTML = gsGroups.map((g, k) => `
      <div class="gs-box rounded-2xl p-3 border-2" data-gi="${k}" ondragover="event.preventDefault();this.classList.add('over')" ondragleave="this.classList.remove('over')" ondrop="gsDrop(event, ${k})" onclick="gsBoxTap(event, ${k})" style="border-color:${g.color};background:${g.color}33">
        <div class="flex items-center gap-2 mb-2">
          <input value="${escapeHtml(g.name)}" maxlength="20" onclick="event.stopPropagation()" oninput="gsGroups[${k}].name=this.value" class="gs-name font-bold text-sm rounded-lg px-2 py-1 w-24" style="background:${g.color}">
          <span class="text-xs text-slate-500">${g.members.length}명</span>
        </div>
        <div class="flex flex-wrap gap-1.5 min-h-[44px]">${g.members.map(chip).join('')}</div>
      </div>`).join('');
}
function gsDragStart(ev) { ev.dataTransfer.setData('text/plain', ev.target.dataset.label); ev.dataTransfer.effectAllowed = 'move'; }
function gsMove(label, gi) {
    gsGroups.forEach(g => { g.members = g.members.filter(m => m !== label); });
    if (gi !== null && gi >= 0 && gsGroups[gi]) gsGroups[gi].members.push(label);
    gsSel = null; renderGroupSetup();
}
function gsDrop(ev, gi) { ev.preventDefault(); ev.stopPropagation(); const l = ev.dataTransfer.getData('text/plain'); if (l) gsMove(l, gi); }
function gsPoolDrop(ev) { ev.preventDefault(); const l = ev.dataTransfer.getData('text/plain'); if (l) gsMove(l, null); }
// 태블릿: 이름을 눌러 고르고 → 모둠 상자를 누르면 옮김
function gsTap(ev) { ev.stopPropagation(); const l = ev.currentTarget.dataset.label; gsSel = gsSel === l ? null : l; renderGroupSetup(); }
function gsBoxTap(ev, gi) { if (gsSel) gsMove(gsSel, gi); }
function gsPoolTap() { if (gsSel) gsMove(gsSel, null); }
function gsSetCount(n) { gsGroups = makeGroupsN(Number(n), gsGroups); renderGroupSetup(); }
function gsClear() { gsGroups.forEach(g => { g.members = []; }); renderGroupSetup(); }
function gsShuffle() {
    const all = roster.map(rosterLabel).sort(() => Math.random() - 0.5);
    gsGroups.forEach(g => { g.members = []; });
    all.forEach((l, i) => gsGroups[i % gsGroups.length].members.push(l));
    renderGroupSetup();
}
async function saveGroupSetup() {
    const item = getItem(); if (!item) return;
    const groups = gsGroups.map((g, k) => ({ id: g.id || newGroupId(), name: String(g.name || (k + 1) + '모둠').trim().slice(0, 20) || (k + 1) + '모둠', color: g.color || GROUP_COLORS[k % GROUP_COLORS.length], members: g.members.slice() }));
    try { await FB.fs.updateDoc(FB.fs.doc(FB.db, 'pf_classes', item.id), { groups }); item.groups = groups; closeGroupSetup(); renderDetail(); showToast('모둠을 저장했습니다.'); }
    catch (e) { alert('모둠 저장 실패: ' + fbErr(e)); }
}

/* ---------------- 칭찬밭에서 모둠 가져오기 ---------------- */
let praiseFB = null;
async function praiseConnect() {
    const cfg = (window.PF_CONFIG || {}).praiseFirebase;
    if (!cfg || !cfg.apiKey) throw new Error('칭찬밭 연결 정보가 config.js에 없습니다.');
    if (praiseFB) return praiseFB;
    const [appM, auM, fsM] = await Promise.all([import(SDK + 'firebase-app.js'), import(SDK + 'firebase-auth.js'), import(SDK + 'firebase-firestore.js')]);
    let app; try { app = appM.getApp('praise'); } catch (e) { app = appM.initializeApp(cfg, 'praise'); }
    const auth = auM.getAuth(app); auth.languageCode = 'ko';
    if (auth.authStateReady) await auth.authStateReady();
    praiseFB = { auM, fsM, auth, db: fsM.getFirestore(app) };
    return praiseFB;
}
async function importPraiseGroups() {
    const btn = $('gs-import'); const orig = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin mr-1"></i>가져오는 중...';
    try {
        const p = await praiseConnect();
        if (!p.auth.currentUser) {
            const prov = new p.auM.GoogleAuthProvider();
            const want = FB.auth && FB.auth.currentUser ? FB.auth.currentUser.email : '';
            if (prov.setCustomParameters) prov.setCustomParameters(want ? { login_hint: want } : { prompt: 'select_account' });
            await p.auM.signInWithPopup(p.auth, prov);
        }
        // 칭찬밭을 ver2 로 교체했으면 ver2 의 모둠을 읽음
        const act = await p.fsM.getDoc(p.fsM.doc(p.db, 'classroom', 'active'));
        const s = await p.fsM.getDoc(p.fsM.doc(p.db, 'classroom', act.exists() && act.data().use === 'v2' ? 'groups-v2' : 'groups'));
        const list = s.exists() ? (s.data().groups || []) : [];
        if (!list.length) { alert('칭찬밭에 저장된 모둠이 없습니다.\n칭찬밭 → 자리 바꾸기 → [👥 모둠 정하기]에서 모둠을 만들고 [💾 모둠 저장]을 눌러 주세요.'); return; }
        // 칭찬밭 이름(김철수) → 명부 이름표(6번 김철수)
        const toLabel = n => { const r = roster.find(x => x.name === n) || roster.find(x => personKey(x.name) === personKey(n)); return r ? rosterLabel(r) : n; };
        gsGroups = list.map((g, k) => ({ id: newGroupId(), name: g.name || (k + 1) + '모둠', color: g.color || GROUP_COLORS[k % GROUP_COLORS.length], members: (g.members || []).map(toLabel) }));
        renderGroupSetup(); showToast(`칭찬밭 모둠 ${gsGroups.length}개를 가져왔습니다. 확인 후 [저장]을 눌러 주세요.`);
    } catch (e) {
        const m = String(e && (e.code || e.message) || e);
        alert(/permission/i.test(m) ? '칭찬밭 자료를 읽을 권한이 없습니다. 칭찬밭에 쓰는 구글 계정으로 로그인해 주세요.' : /popup/i.test(m) ? '로그인 창이 막혔거나 닫혔습니다. 다시 눌러 주세요.' : '가져오기 실패: ' + m);
    } finally { btn.disabled = false; btn.innerHTML = orig; }
}

/* ---------------- 학생: 모둠 들어가기 ---------------- */
let roomG = null, roomMe = '', roomUnsub = null;
function studentGroupEnter(item) {
    $('ge-title').innerText = item.title;
    $('ge-mode').innerText = MODE_INFO[classMode(item)].name;
    const sel = $('ge-name');
    sel.innerHTML = '<option value="">👇 내 번호와 이름을 고르세요</option>' + roster.map(s => `<option value="${escapeHtml(rosterLabel(s))}">${escapeHtml(rosterLabel(s))}</option>`).join('');
    const saved = sessionStorage.getItem('pf_me_' + item.id) || '';
    if (saved && roster.some(s => rosterLabel(s) === saved)) sel.value = saved;
    renderGroupEnterList(item);
    routeTo('group-enter');
}
function renderGroupEnterList(item) {
    const groups = groupList(item), me = $('ge-name').value, mine = me ? findGroupOf(item, me) : null;
    $('ge-mine').innerHTML = mine ? `<button onclick="enterMyGroup()" class="grp-btn w-full font-bold py-4 rounded-2xl text-lg"><span class="grp-name-chip px-3 py-1 rounded-full mr-2" style="background:${mine.color}">${escapeHtml(mine.name)}</span>으로 들어가기 →</button>`
        : me ? '<p class="text-sm text-amber-600">내 이름이 어느 모둠에도 없어요. 아래에서 내 모둠을 직접 골라 주세요.</p>' : '';
    $('ge-groups').innerHTML = groups.length ? groups.map(g => `<button onclick="enterGroupAs('${g.id}')" class="text-left rounded-2xl p-3 border-2 hover:shadow" style="border-color:${g.color};background:${g.color}22"><span class="grp-name-chip font-bold px-2 py-0.5 rounded-full text-sm" style="background:${g.color}">${escapeHtml(g.name)}</span><span class="block text-xs text-slate-600 mt-1">${(g.members || []).map(escapeHtml).join(', ')}</span></button>`).join('')
        : '<p class="text-sm text-slate-400">선생님이 아직 모둠을 정하지 않았어요.</p>';
}
function enterMyGroup() { const item = getItem(); const me = $('ge-name').value; const g = findGroupOf(item, me); if (g) enterGroupAs(g.id); }
function enterGroupAs(gid) {
    const item = getItem(); const me = $('ge-name').value;
    if (!me) { alert('먼저 내 번호와 이름을 골라 주세요.'); $('ge-name').focus(); return; }
    sessionStorage.setItem('pf_me_' + item.id, me);
    roomMe = me; openGroupRoom(gid);
}

/* ---------------- 모둠 방 (채팅 · 보드 공통) ---------------- */
function openGroupRoom(gid) {
    const item = getItem(); if (!item) return;
    const g = groupList(item).find(x => x.id === gid); if (!g) { alert('모둠을 찾을 수 없습니다.'); return; }
    if (!IS_STUDENT) roomMe = '선생님';
    roomG = g;
    routeTo('group');
    $('gr-title').innerText = item.title;
    $('gr-chip').innerText = g.name; $('gr-chip').style.background = g.color;
    $('gr-members').innerText = (g.members || []).join(', ');
    $('gr-me').innerText = roomMe;
    const sw = $('gr-switch');
    sw.classList.toggle('hidden', IS_STUDENT);
    sw.innerHTML = groupList(item).map(x => `<option value="${x.id}" ${x.id === gid ? 'selected' : ''}>${escapeHtml(x.name)}</option>`).join('');
    const mode = classMode(item);
    $('gr-chat').classList.toggle('hidden', mode !== 'chat');
    $('gr-board').classList.toggle('hidden', mode !== 'board');
    stopRoom();
    if (mode === 'chat') startChat(item, g); else startBoard(item, g);
}
function stopRoom() { if (roomUnsub) { try { roomUnsub(); } catch (e) {} roomUnsub = null; } }
function leaveGroupRoom() {
    stopRoom();
    const item = getItem();
    if (IS_STUDENT) studentGroupEnter(item); else routeTo('portfolio-detail');
}
function isYouTube(u) { const m = String(u || '').match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([\w-]{6,})/); return m ? m[1] : ''; }
function safeUrl(u) { u = String(u || '').trim(); if (!u) return ''; if (!/^https?:\/\//i.test(u)) u = 'https://' + u; try { return new URL(u).href; } catch (e) { return ''; } }
function openVideo(u) {
    const id = isYouTube(u);
    if (!id) { if (/^https?:\/\//i.test(u)) window.open(u, '_blank', 'noopener'); return; }
    $('video-frame').src = 'https://www.youtube.com/embed/' + id + '?autoplay=1';
    $('modal-video').classList.remove('hidden');
}
function closeVideo() { $('video-frame').src = 'about:blank'; $('modal-video').classList.add('hidden'); }

/* ---------------- 💬 모둠 토의 (채팅) ---------------- */
let chatMsgs = [];
function startChat(item, g) {
    const F = FB.fs; chatMsgs = []; $('chat-list').innerHTML = '<p class="text-center text-slate-400 text-sm py-8">불러오는 중...</p>';
    roomUnsub = F.onSnapshot(F.query(F.collection(FB.db, 'pf_classes', item.id, 'chat'), F.where('g', '==', g.id)), snap => {
        chatMsgs = snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (a.at || 0) - (b.at || 0));
        renderChat();
    }, e => { $('chat-list').innerHTML = '<p class="text-center text-rose-500 text-sm py-8">채팅을 불러오지 못했습니다: ' + escapeHtml(fbErr(e)) + '</p>'; });
    setTimeout(() => $('chat-text').focus(), 100);
}
function renderChat() {
    const box = $('chat-list'); const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    box.innerHTML = chatMsgs.length ? chatMsgs.map(m => {
        const mine = m.name === roomMe;
        const vid = isYouTube(m.link);
        const link = m.link ? (vid
            ? `<button data-url="${escapeHtml(m.link)}" onclick="openVideo(this.dataset.url)" class="block mt-1 rounded-xl overflow-hidden border relative w-56"><img src="https://img.youtube.com/vi/${vid}/mqdefault.jpg" class="w-full"><span class="absolute inset-0 flex items-center justify-center"><i class="fa-solid fa-circle-play text-4xl text-white drop-shadow"></i></span></button>`
            : `<a href="${escapeHtml(m.link)}" target="_blank" rel="noopener" class="block mt-1 text-sm underline break-all text-indigo-700"><i class="fa-solid fa-link mr-1"></i>${escapeHtml(m.link)}</a>`) : '';
        const photo = m.photo ? `<div class="mt-1">${imgHtml(m.photo, 'max-w-[240px] max-h-60 rounded-xl border cursor-zoom-in')}</div>` : '';
        const time = m.at ? new Date(m.at).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }) : '';
        return `<div class="flex ${mine ? 'justify-end' : 'justify-start'}">
          <div class="max-w-[80%]">
            <div class="text-[11px] text-slate-500 mb-0.5 ${mine ? 'text-right' : ''}">${escapeHtml(m.name)} · ${time}${IS_STUDENT ? '' : ` <button onclick="deleteChat('${m.id}')" title="지우기" class="text-slate-400 hover:text-rose-500 ml-1"><i class="fa-solid fa-xmark"></i></button>`}</div>
            <div class="chat-bubble ${mine ? 'mine' : ''} rounded-2xl px-3 py-2 text-sm whitespace-pre-wrap break-words">${escapeHtml(m.text || '')}${photo}${link}</div>
          </div></div>`;
    }).join('') : '<p class="text-center text-slate-400 text-sm py-8">첫 이야기를 남겨 보세요! 사진(📷)과 링크(🔗)도 붙일 수 있어요.</p>';
    hydrate(box);
    box.querySelectorAll('img[data-ref]').forEach(img => { img.onclick = () => openFullImage(img.src); });
    if (atBottom || chatMsgs.length < 3) box.scrollTop = box.scrollHeight;
}
function openFullImage(src) { $('full-qr-img').src = src; $('full-qr-head').classList.add('hidden'); $('modal-qr-fullscreen').classList.remove('hidden'); }
let chatPending = { photo: '', link: '' };
function chatPickPhoto(input) {
    const f = input.files && input.files[0]; input.value = ''; if (!f) return;
    resizeImage(f, d => { chatPending.photo = d; renderChatPending(); });
}
function chatAddLink() {
    const u = safeUrl(prompt('붙일 링크(동영상·사이트 주소)를 넣어 주세요.', chatPending.link || 'https://'));
    if (u === '' ) return; chatPending.link = u; renderChatPending();
}
function renderChatPending() {
    const p = chatPending;
    $('chat-pending').innerHTML = (p.photo ? `<span class="relative inline-block"><img src="${p.photo}" class="h-14 rounded-lg border"><button onclick="chatPending.photo='';renderChatPending()" class="ep-del absolute -top-2 -right-2 w-5 h-5 rounded-full text-[10px]"><i class="fa-solid fa-xmark"></i></button></span>` : '')
        + (p.link ? `<span class="inline-flex items-center gap-1 text-xs bg-indigo-50 text-indigo-700 rounded-full px-2 py-1 max-w-[220px]"><i class="fa-solid fa-link"></i><span class="truncate">${escapeHtml(p.link)}</span><button onclick="chatPending.link='';renderChatPending()" class="ml-1"><i class="fa-solid fa-xmark"></i></button></span>` : '');
    $('chat-pending').classList.toggle('hidden', !p.photo && !p.link);
}
async function sendChat() {
    const item = getItem(); if (!item || !roomG) return;
    const text = $('chat-text').value.trim().slice(0, 1000);
    if (!text && !chatPending.photo && !chatPending.link) return;
    if (IS_STUDENT && isClosed(item)) { alert('마감되어 더 쓸 수 없어요.'); return; }
    const btn = $('chat-send'); btn.disabled = true;
    try {
        let photo = '';
        if (chatPending.photo) photo = (await uploadPhotos(item.id, [chatPending.photo]))[0];
        await FB.fs.setDoc(FB.fs.doc(FB.fs.collection(FB.db, 'pf_classes', item.id, 'chat')), { g: roomG.id, name: roomMe.slice(0, 40), text, photo, link: chatPending.link.slice(0, 500), at: Date.now() });
        $('chat-text').value = ''; chatPending = { photo: '', link: '' }; renderChatPending();
        $('chat-list').scrollTop = $('chat-list').scrollHeight;
    } catch (e) { alert('보내지 못했습니다: ' + fbErr(e)); }
    finally { btn.disabled = false; $('chat-text').focus(); }
}
function chatKey(ev) { if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); sendChat(); } }
async function deleteChat(id) {
    if (!confirm('이 글을 지울까요?')) return;
    try { await FB.fs.deleteDoc(FB.fs.doc(FB.db, 'pf_classes', getItem().id, 'chat', id)); } catch (e) { alert('지우기 실패: ' + fbErr(e)); }
}

/* ---------------- 🖍️ 모둠 발표자료 (보드) ---------------- */
const BW = 1600, BH = 1000; // 보드 논리 크기 (화면 크기와 관계없이 같은 자리에 보이게)
const BOARD_COLORS = ['#111827', '#ef4444', '#f59e0b', '#10b981', '#3b82f6', '#8b5cf6', '#ec4899', '#ffffff'];
const BOARD_SIZES = [{ pen: 4, font: 28, label: '가늘게' }, { pen: 8, font: 40, label: '보통' }, { pen: 16, font: 64, label: '굵게' }];
// 학생은 로그인이 없으므로, 이 기기에만 있는 비밀 열쇠로 '내가 올린 것'을 증명함 (서버에는 읽을 수 없는 자물쇠 bkeys 로 저장)
let bDev = ''; try { bDev = localStorage.getItem('pf_bdev') || ''; if (!bDev) { bDev = randHex(16); localStorage.setItem('pf_bdev', bDev); } } catch (e) { bDev = bDev || randHex(16); }
function bRef(col, id) { return FB.fs.doc(FB.db, 'pf_classes', getItem().id, col, id); }
function bKey(id) { return sha256Hex('pf-board|' + bDev + '|' + roomMe + '|' + id); }
function notMine(it) { return IS_STUDENT && !!it && it.by !== roomMe; }
function bErr(e, what) { return isClosed(getItem()) ? '마감되어 더 고칠 수 없어요.' : IS_STUDENT && /permission|not-found/i.test((e && e.code || '') + (e && e.message)) ? `내가 이 기기에서 올린 것만 ${what} 수 있어요.\n필요하면 선생님께 부탁해 주세요.` : fbErr(e); }
// 내 것 고치기·지우기: 자물쇠 확인과 함께 한 번에 저장
async function ownWrite(id, change) {
    const b = FB.fs.writeBatch(FB.db);
    if (IS_STUDENT) b.update(bRef('bkeys', id), await keyProof(await bKey(id)));
    if (change) b.update(bRef('board', id), change); else { b.delete(bRef('board', id)); if (!IS_STUDENT) b.delete(bRef('bkeys', id)); }
    await b.commit();
}
let bItems = [], bTool = 'pen', bColor = '#111827', bSize = 1, bDraw = null, bDrag = null;
function startBoard(item, g) {
    const F = FB.fs; bItems = []; renderBoardTools(); renderBoard();
    roomUnsub = F.onSnapshot(F.query(F.collection(FB.db, 'pf_classes', item.id, 'board'), F.where('g', '==', g.id)), snap => {
        bItems = snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (a.at || 0) - (b.at || 0));
        if (!bDrag) renderBoard();
    }, e => alert('보드를 불러오지 못했습니다: ' + fbErr(e)));
    fitBoard();
}
function fitBoard() {
    const st = $('board-stage'); if (!st) return;
    const k = st.clientWidth / BW; st.style.setProperty('--k', k);
}
window.addEventListener('resize', () => { if (state.currentView === 'group') fitBoard(); });
function renderBoardTools() {
    const tools = [['move', 'fa-arrow-pointer', '옮기기'], ['pen', 'fa-pen', '펜'], ['line', 'fa-minus', '직선'], ['text', 'fa-font', '글'], ['img', 'fa-image', '사진'], ['video', 'fa-circle-play', '동영상'], ['eraser', 'fa-eraser', '지우개']];
    $('board-tools').innerHTML = tools.map(([t, ic, nm]) => `<button onclick="setBoardTool('${t}')" class="bt-btn ${bTool === t ? 'on' : ''}" title="${nm}"><i class="fa-solid ${ic}"></i><span>${nm}</span></button>`).join('')
        + '<span class="bt-sep"></span>' + BOARD_COLORS.map(c => `<button onclick="setBoardColor('${c}')" class="bt-color ${bColor === c ? 'on' : ''}" style="background:${c}" title="색"></button>`).join('')
        + '<span class="bt-sep"></span>' + BOARD_SIZES.map((s, i) => `<button onclick="setBoardSize(${i})" class="bt-btn ${bSize === i ? 'on' : ''}" title="${s.label}"><span class="bt-dot" style="width:${s.pen + 2}px;height:${s.pen + 2}px"></span></button>`).join('')
        + (IS_STUDENT ? '' : '<span class="bt-sep"></span><button onclick="clearBoard()" class="bt-btn" title="모두 지우기"><i class="fa-solid fa-trash"></i><span>모두 지우기</span></button>');
    const st = $('board-stage'); if (st) st.dataset.tool = bTool;
}
function setBoardTool(t) {
    if (t === 'img') { $('board-file').click(); return; }
    if (t === 'video') { addBoardVideo(); return; }
    bTool = t; renderBoardTools();
}
function setBoardColor(c) { bColor = c; renderBoardTools(); }
function setBoardSize(i) { bSize = i; renderBoardTools(); }
function bPoint(ev) {
    const r = $('board-stage').getBoundingClientRect();
    return { x: Math.round((ev.clientX - r.left) / r.width * BW), y: Math.round((ev.clientY - r.top) / r.height * BH) };
}
function ptsToPath(p) { if (!p || p.length < 2) return ''; let d = `M${p[0]} ${p[1]}`; for (let i = 2; i < p.length; i += 2) d += ` L${p[i]} ${p[i + 1]}`; if (p.length === 2) d += ` L${p[0] + 0.1} ${p[1]}`; return d; }
function renderBoard() {
    const svg = $('board-svg'), html = $('board-html'); if (!svg || !html) return;
    const lines = bItems.filter(i => i.t === 'pen' || i.t === 'line');
    svg.innerHTML = lines.map(i => `<path data-id="${i.id}" class="b-stroke" d="${ptsToPath(i.pts)}" stroke="${escapeHtml(i.c || '#111827')}" stroke-width="${Number(i.s) || 6}" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`).join('') + '<path id="board-temp" fill="none" stroke-linecap="round" stroke-linejoin="round"/>';
    html.innerHTML = bItems.filter(i => i.t === 'text' || i.t === 'img' || i.t === 'video').map(i => {
        const pos = `left:${i.x / BW * 100}%;top:${i.y / BH * 100}%;width:${(i.w || 300) / BW * 100}%;`;
        const handle = '<span class="b-resize" data-resize="1"></span>';
        if (i.t === 'text') return `<div data-id="${i.id}" class="b-item b-text" style="${pos}color:${escapeHtml(i.c || '#111827')};font-size:calc(var(--k) * ${Number(i.s) || 40}px)">${escapeHtml(i.text || '')}${handle}</div>`;
        if (i.t === 'img') return `<div data-id="${i.id}" class="b-item b-img" style="${pos}">${imgHtml(i.ref, 'w-full h-auto block rounded pointer-events-none')}${handle}</div>`;
        const vid = isYouTube(i.url);
        return `<div data-id="${i.id}" class="b-item b-video" style="${pos}"><div class="relative rounded-lg overflow-hidden bg-slate-800" style="aspect-ratio:16/9">${vid ? `<img src="https://img.youtube.com/vi/${vid}/hqdefault.jpg" class="w-full h-full object-cover pointer-events-none">` : `<div class="w-full h-full flex items-center justify-center text-white text-xs p-2 break-all">${escapeHtml(i.url)}</div>`}<button class="b-play" data-url="${escapeHtml(i.url)}" onclick="openVideo(this.dataset.url)"><i class="fa-solid fa-circle-play"></i></button></div>${handle}</div>`;
    }).join('');
    hydrate(html);
}
// 보드 위 손가락·마우스 동작
function boardDown(ev) {
    if (ev.button !== undefined && ev.button > 0) return;
    const p = bPoint(ev), stage = $('board-stage');
    const itemEl = ev.target.closest('[data-id]');
    if (ev.target.closest('.b-play')) return;
    if (bTool === 'eraser') { if (itemEl) deleteBoardItem(itemEl.dataset.id); return; }
    if (IS_STUDENT && isClosed(getItem())) { showToast('마감되어 더 고칠 수 없어요.'); return; }
    if (bTool === 'move') {
        if (!itemEl) return;
        const it = bItems.find(x => x.id === itemEl.dataset.id); if (!it) return;
        if (it.pts && notMine(it)) { showToast(it.by + ' 친구가 그린 선이에요.'); return; }
        bDrag = { it, el: itemEl, start: p, resize: !!ev.target.dataset.resize, orig: JSON.parse(JSON.stringify(it)) };
        try { stage.setPointerCapture(ev.pointerId); } catch (e) {} ev.preventDefault(); return;
    }
    if (bTool === 'text') { addBoardText(p); return; }
    if (bTool === 'pen' || bTool === 'line') {
        bDraw = { t: bTool, pts: [p.x, p.y] }; try { stage.setPointerCapture(ev.pointerId); } catch (e) {} ev.preventDefault(); drawTemp();
    }
}
function boardMove(ev) {
    if (bDraw) {
        const p = bPoint(ev);
        if (bDraw.t === 'line') bDraw.pts = [bDraw.pts[0], bDraw.pts[1], p.x, p.y];
        else { const n = bDraw.pts.length; if (Math.hypot(p.x - bDraw.pts[n - 2], p.y - bDraw.pts[n - 1]) >= 4) bDraw.pts.push(p.x, p.y); }
        drawTemp(); return;
    }
    if (bDrag) {
        const p = bPoint(ev), dx = p.x - bDrag.start.x, dy = p.y - bDrag.start.y, o = bDrag.orig, it = bDrag.it;
        if (bDrag.resize) it.w = Math.min(BW, Math.max(80, (o.w || 300) + dx));
        else if (o.pts) it.pts = o.pts.map((v, i) => v + (i % 2 ? dy : dx));
        else { it.x = Math.max(-40, Math.min(BW - 60, o.x + dx)); it.y = Math.max(-20, Math.min(BH - 40, o.y + dy)); }
        renderBoard();
    }
}
async function boardUp() {
    if (bDraw) {
        const d = bDraw; bDraw = null; $('board-temp').setAttribute('d', '');
        let pts = d.pts; if (d.t === 'pen' && pts.length > 2000) { const step = Math.ceil(pts.length / 2000) * 2; const s = []; for (let i = 0; i < pts.length; i += step) s.push(pts[i], pts[i + 1]); pts = s; }
        if (d.t === 'line' && pts.length < 4) return;
        await addBoardItem({ t: d.t, pts, c: bColor, s: BOARD_SIZES[bSize].pen });
        return;
    }
    if (bDrag) {
        const { it, orig } = bDrag; bDrag = null;
        const ch = {}; ['x', 'y', 'w', 'pts'].forEach(k => { if (JSON.stringify(it[k]) !== JSON.stringify(orig[k]) && it[k] !== undefined) ch[k] = it[k]; });
        if (Object.keys(ch).length) { try { if (ch.pts) await ownWrite(it.id, ch); else await FB.fs.updateDoc(bRef('board', it.id), ch); } catch (e) { Object.assign(it, orig); alert('옮기지 못했습니다: ' + bErr(e, '옮길')); } }
        renderBoard();
    }
}
function boardDbl(ev) {
    if (bTool !== 'move') return;
    const el = ev.target.closest('[data-id]'); if (!el) return;
    const it = bItems.find(x => x.id === el.dataset.id); if (!it || it.t !== 'text') return;
    if (notMine(it)) { showToast(it.by + ' 친구가 쓴 글이에요. 옮기기만 할 수 있어요.'); return; }
    const t = prompt('글을 고쳐 주세요.', it.text || ''); if (t === null) return;
    ownWrite(it.id, { text: t.slice(0, 1000) }).catch(e => alert(bErr(e, '고칠')));
}
function drawTemp() { const t = $('board-temp'); t.setAttribute('d', ptsToPath(bDraw.pts)); t.setAttribute('stroke', bColor); t.setAttribute('stroke-width', BOARD_SIZES[bSize].pen); }
async function addBoardItem(d) {
    try {
        const ref = FB.fs.doc(FB.fs.collection(FB.db, 'pf_classes', getItem().id, 'board')), b = FB.fs.writeBatch(FB.db);
        b.set(ref, { g: roomG.id, by: roomMe.slice(0, 40), at: Date.now(), ...d });
        if (IS_STUDENT) b.set(bRef('bkeys', ref.id), { p: await bKey(ref.id) });
        await b.commit();
    } catch (e) { alert('보드에 올리지 못했습니다: ' + (isClosed(getItem()) ? '마감되었어요.' : fbErr(e))); }
}
function addBoardText(p) {
    const t = prompt('보드에 쓸 글을 넣어 주세요.'); if (!t || !t.trim()) return;
    const font = BOARD_SIZES[bSize].font;
    addBoardItem({ t: 'text', x: p.x, y: p.y, w: Math.min(BW - p.x, Math.max(200, Math.min(700, t.length * font * 0.9))), text: t.slice(0, 1000), c: bColor === '#ffffff' ? '#111827' : bColor, s: font });
}
function boardPickPhoto(input) {
    const f = input.files && input.files[0]; input.value = ''; if (!f) return;
    resizeImage(f, async d => {
        try { const ref = (await uploadPhotos(getItem().id, [d]))[0]; await addBoardItem({ t: 'img', x: 560 + Math.round(Math.random() * 80), y: 260 + Math.round(Math.random() * 80), w: 480, ref }); }
        catch (e) { alert('사진을 올리지 못했습니다: ' + fbErr(e)); }
    });
}
function addBoardVideo() {
    const u = safeUrl(prompt('동영상 주소(유튜브 등)를 넣어 주세요.', 'https://'));
    if (!u || u === 'https://') return;
    addBoardItem({ t: 'video', x: 520 + Math.round(Math.random() * 80), y: 300 + Math.round(Math.random() * 80), w: 480, url: u.slice(0, 500) });
}
async function deleteBoardItem(id) {
    const it = bItems.find(x => x.id === id);
    if (notMine(it)) { showToast(it.by + ' 친구가 올린 것이라 지울 수 없어요.'); return; }
    try { await ownWrite(id, null); } catch (e) { alert('지우지 못했습니다: ' + bErr(e, '지울')); }
}
async function clearBoard() {
    if (!bItems.length || !confirm(`${roomG.name} 보드를 모두 지울까요? 되돌릴 수 없습니다.`)) return;
    try { const all = bItems.slice(); for (let i = 0; i < all.length; i += 200) { const b = FB.fs.writeBatch(FB.db); all.slice(i, i + 200).forEach(x => { b.delete(bRef('board', x.id)); b.delete(bRef('bkeys', x.id)); }); await b.commit(); } } catch (e) { alert('지우기 실패: ' + fbErr(e)); }
}
