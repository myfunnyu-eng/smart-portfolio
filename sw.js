// 앱 설치(바탕화면 아이콘)용 서비스 워커
// 화면 파일은 항상 인터넷에서 새로 받습니다(고친 내용이 바로 반영되도록 저장해 두지 않음).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
    if (e.request.mode !== 'navigate') return; // 파이어베이스 통신·사진은 건드리지 않음
    e.respondWith(fetch(e.request).catch(() => new Response(
        '<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font-family:sans-serif;text-align:center;padding:60px 20px;color:#334155"><h2>인터넷에 연결되어 있지 않습니다</h2><p>연결을 확인한 뒤 다시 열어 주세요.</p></body>',
        { headers: { 'Content-Type': 'text/html; charset=utf-8' } })));
});
