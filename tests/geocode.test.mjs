// 도로명 주소로 위치 찾기 · 카카오를 가짜로 바꿔 진짜 키·네트워크 없이 확인합니다.
// 정상(주소·장소), 주소가 없으면 장소 검색으로, 400(검색어), 405, 500(키 없음), 401·429·시간 초과, 키가 응답에 안 나감
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleGeocode, fromAddress, KAKAO_ADDRESS_URL, KAKAO_KEYWORD_URL } from '../lib/geocode.js';
import geocode from '../api/geocode.js';

const ENV = { KAKAO_REST_API_KEY: 'test-key-not-real' };
const get = (q, type = 'address', method = 'GET') =>
  new Request(`http://localhost/api/geocode?${new URLSearchParams({ q, type })}`, { method });

// 가짜 카카오: 주소 URL과 키워드 URL에 정해 둔 답을 돌려주고 받은 요청을 기록합니다
function fakeKakao({ address = [], keyword = [], status = 200 } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    if (status !== 200) return new Response('{}', { status });
    const documents = url.startsWith(KAKAO_ADDRESS_URL) ? address : keyword;
    return Response.json({ documents, meta: { total_count: documents.length } });
  };
  fn.calls = calls;
  return fn;
}

const ROAD_DOC = {
  address_name: '서울 동대문구 이문동 264-1', address_type: 'ROAD_ADDR', x: '127.062019', y: '37.595494',
  road_address: { address_name: '서울 동대문구 휘경로 20', building_name: '' },
};
const PLACE_DOC = { place_name: '한국외국어대학교 서울캠퍼스', road_address_name: '서울 동대문구 이문로 107', address_name: '서울 동대문구 이문동 270', x: '127.0578', y: '37.5975' };

test('도로명 주소: 건물 번호까지 맞으면 precise, 카카오 키는 헤더로만 보낸다', async () => {
  const fetchImpl = fakeKakao({ address: [ROAD_DOC] });
  const res = await handleGeocode(get('서울 동대문구 휘경로 20'), { fetchImpl, env: ENV });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json();
  assert.deepEqual(body, {
    source: 'kakao',
    results: [{ name: '서울 동대문구 휘경로 20', label: '서울 동대문구 휘경로 20', lat: 37.595494, lng: 127.062019, precise: true }],
  });
  assert.equal(fetchImpl.calls.length, 1);
  assert.ok(fetchImpl.calls[0].url.startsWith(KAKAO_ADDRESS_URL));
  assert.equal(new URL(fetchImpl.calls[0].url).searchParams.get('query'), '서울 동대문구 휘경로 20');
  assert.equal(fetchImpl.calls[0].init.headers.Authorization, 'KakaoAK test-key-not-real');
  assert.equal(JSON.stringify(body).includes('test-key'), false);
});

test('도로 이름만 맞은 주소(ROAD)는 precise가 아니다', () => {
  assert.equal(fromAddress({ ...ROAD_DOC, address_type: 'ROAD', road_address: null, address_name: '서울 성북구 화랑로' }).precise, false);
});

test('주소 검색에 없으면 장소 이름 검색으로 한 번 더 찾는다', async () => {
  const fetchImpl = fakeKakao({ address: [], keyword: [PLACE_DOC] });
  const body = await (await handleGeocode(get('한국외대 서울캠퍼스'), { fetchImpl, env: ENV })).json();
  assert.equal(fetchImpl.calls.length, 2);
  assert.ok(fetchImpl.calls[1].url.startsWith(KAKAO_KEYWORD_URL));
  assert.equal(body.results[0].name, '한국외국어대학교 서울캠퍼스');
  assert.equal(body.results[0].precise, true);
});

test('type=place는 장소 이름 검색부터 한다', async () => {
  const fetchImpl = fakeKakao({ keyword: [PLACE_DOC] });
  await handleGeocode(get('한국외대', 'place'), { fetchImpl, env: ENV });
  assert.ok(fetchImpl.calls[0].url.startsWith(KAKAO_KEYWORD_URL));
});

test('둘 다 없으면 빈 결과', async () => {
  const body = await (await handleGeocode(get('없는주소 999'), { fetchImpl: fakeKakao(), env: ENV })).json();
  assert.deepEqual(body.results, []);
});

test('검색어가 짧거나 길면 400, GET이 아니면 405', async () => {
  const fetchImpl = fakeKakao();
  assert.equal((await handleGeocode(get('가'), { fetchImpl, env: ENV })).status, 400);
  assert.equal((await handleGeocode(get('가'.repeat(61)), { fetchImpl, env: ENV })).status, 400);
  assert.equal((await handleGeocode(get('휘경로 20', 'address', 'POST'), { fetchImpl, env: ENV })).status, 405);
  assert.equal(fetchImpl.calls.length, 0);
});

test('키가 없으면 500 NO_KEY (화면은 OpenStreetMap으로 넘어감)', async () => {
  const res = await handleGeocode(get('휘경로 20'), { fetchImpl: fakeKakao(), env: {} });
  assert.equal(res.status, 500);
  assert.equal((await res.json()).code, 'NO_KEY');
});

test('카카오가 401(키 틀림·카카오맵 꺼짐)이면 502, 429면 429', async () => {
  const r401 = await handleGeocode(get('휘경로 20'), { fetchImpl: fakeKakao({ status: 401 }), env: ENV });
  assert.equal(r401.status, 502);
  assert.equal((await r401.json()).upstream, 401);
  assert.equal((await handleGeocode(get('휘경로 20'), { fetchImpl: fakeKakao({ status: 429 }), env: ENV })).status, 429);
});

test('카카오가 답하지 않으면 504', async () => {
  const slow = (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  const res = await handleGeocode(get('휘경로 20'), { fetchImpl: slow, env: ENV, timeoutMs: 20 });
  assert.equal(res.status, 504);
});

test('api/geocode.js는 fetch(request) 형식이다', () => {
  assert.equal(typeof geocode.fetch, 'function');
});
