// 도로명 주소·장소 이름 → 좌표 · 카카오 로컬 API · api/geocode.js와 시험(tests/geocode.test.mjs)이 함께 씁니다.
//
//   GET /api/geocode?q=서울 동대문구 휘경로 20&type=address|place
//     → 200 {results: [{name, label, lat, lng, precise}], source: 'kakao'}
//     → 400 잘못된 검색어 · 405 GET 아님 · 500 키 없음 · 429 한도 초과 · 504 시간 초과 · 502 카카오 오류
//
// 키는 환경 변수 KAKAO_REST_API_KEY에서만 읽습니다(코드·저장소·로그·응답에는 적지 않습니다).
// 검색어는 저장하지도, 로그에 남기지도 않습니다.
import { fail } from './db.js';

export const KAKAO_ADDRESS_URL = 'https://dapi.kakao.com/v2/local/search/address.json';
export const KAKAO_KEYWORD_URL = 'https://dapi.kakao.com/v2/local/search/keyword.json';
export const TIMEOUT_MS = 5000;
export const MAX_QUERY = 60;
const SIZE = 5;
const TAG = 'geocode';
const NO_STORE = { 'Cache-Control': 'no-store' };

// 주소 검색 결과: 건물 번호까지 맞은 주소(ROAD_ADDR·REGION_ADDR)만 precise
export function fromAddress(doc) {
  const road = doc.road_address || null;
  const label = road?.address_name || doc.address_name || '';
  return {
    name: road?.building_name || label,
    label,
    lat: Number(doc.y),
    lng: Number(doc.x),
    precise: doc.address_type === 'ROAD_ADDR' || doc.address_type === 'REGION_ADDR',
  };
}

// 키워드(장소 이름) 검색 결과: 가게·학교 같은 한 지점이라 precise
export function fromKeyword(doc) {
  return {
    name: doc.place_name || doc.road_address_name || doc.address_name || '',
    label: doc.road_address_name || doc.address_name || '',
    lat: Number(doc.y),
    lng: Number(doc.x),
    precise: true,
  };
}

const valid = (r) => Number.isFinite(r.lat) && Number.isFinite(r.lng) && r.lat !== 0 && r.lng !== 0;

async function askKakao({ fetchImpl, key, url, q, timeoutMs }) {
  const params = new URLSearchParams({ query: q, size: String(SIZE) });
  let res;
  try {
    res = await fetchImpl(`${url}?${params}`, {
      headers: { Authorization: `KakaoAK ${key}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      console.error(`[${TAG}] 카카오 시간 초과 ${timeoutMs}ms`);
      return { error: fail(504, 'TIMEOUT', '주소 검색이 너무 오래 걸려요. 잠시 뒤 다시 찾아 주세요.') };
    }
    console.error(`[${TAG}] 카카오 연결 실패 ${e?.name ?? ''}`);
    return { error: fail(502, 'UPSTREAM', '주소 검색 서버에 연결하지 못했어요.') };
  }
  if (res.status === 429) return { error: fail(429, 'RATE_LIMIT', '주소 검색 사용량이 오늘 한도를 넘었어요. 내일 다시 찾아 주세요.') };
  if (!res.ok) {
    // 401·403: 키가 틀렸거나 카카오맵 사용 설정이 꺼져 있음
    console.error(`[${TAG}] 카카오 응답 ${res.status}`);
    return { error: fail(502, 'UPSTREAM', '주소 검색 서버가 요청을 받지 않았어요.', { upstream: res.status }) };
  }
  let data;
  try {
    data = await res.json();
  } catch {
    return { error: fail(502, 'UPSTREAM', '주소 검색 결과를 읽지 못했어요.') };
  }
  return { docs: Array.isArray(data?.documents) ? data.documents : [] };
}

export async function handleGeocode(request, deps = {}) {
  const { fetchImpl = fetch, env = process.env, timeoutMs = TIMEOUT_MS } = deps;
  if (request.method !== 'GET') return fail(405, 'METHOD', '이 주소는 GET 요청만 받습니다.', {}, { Allow: 'GET' });

  const url = new URL(request.url);
  const q = (url.searchParams.get('q') ?? '').replace(/\s+/g, ' ').trim();
  const type = url.searchParams.get('type') === 'place' ? 'place' : 'address';
  if (q.length < 2) return fail(400, 'BAD_QUERY', '찾을 주소나 장소 이름을 2자 이상 적어 주세요.');
  if (q.length > MAX_QUERY) return fail(400, 'BAD_QUERY', `검색어는 ${MAX_QUERY}자 이하로 적어 주세요.`);

  const key = String(env.KAKAO_REST_API_KEY ?? '').trim();
  if (!key) {
    console.error(`[${TAG}] 환경 변수가 없습니다: KAKAO_REST_API_KEY`);
    return fail(500, 'NO_KEY', '서버에 카카오 키가 설정되어 있지 않습니다.', {
      hint: 'Vercel 프로젝트 Settings → Environment Variables에 KAKAO_REST_API_KEY를 추가한 뒤 다시 배포합니다.',
    });
  }

  // 주소는 주소 검색 → (없으면) 장소 검색, 장소 이름은 그 반대 순서로 찾는다
  const order = type === 'place'
    ? [[KAKAO_KEYWORD_URL, fromKeyword], [KAKAO_ADDRESS_URL, fromAddress]]
    : [[KAKAO_ADDRESS_URL, fromAddress], [KAKAO_KEYWORD_URL, fromKeyword]];
  for (const [endpoint, map] of order) {
    const r = await askKakao({ fetchImpl, key, url: endpoint, q, timeoutMs });
    if (r.error) return r.error;
    const results = r.docs.map(map).filter(valid).slice(0, SIZE);
    if (results.length) return Response.json({ results, source: 'kakao' }, { headers: NO_STORE });
  }
  return Response.json({ results: [], source: 'kakao' }, { headers: NO_STORE });
}
