// 지도: 카카오 지도 JavaScript SDK. 필요할 때만 불러옵니다.
// 거리는 직선거리이고, 도보 시간은 직선거리에 1.3배(길 돌아가는 몫)를 곱해 분당 67m로 어림합니다.
'use strict';

// 카카오 JavaScript 키는 화면에서 쓰라고 만든 공개 키입니다. 카카오 콘솔(앱 → 플랫폼 키 → JavaScript SDK 도메인)에
// 등록한 주소(localhost:3000, first-home-rose.vercel.app)에서만 작동합니다. 주소 검색용 REST 키와는 다릅니다.
const KAKAO_JS_KEY = '44df34a5090ecc0f51cd5d2ad4104e6e';
const KAKAO_SDK = `https://dapi.kakao.com/v2/maps/sdk.js?appkey=${KAKAO_JS_KEY}&autoload=false`;
const SEARCH_URL = 'https://nominatim.openstreetmap.org/search';

export const SEOUL = [37.5665, 126.978];
export const DETOUR = 1.3;
export const WALK_M_PER_MIN = 67;

let sdkPromise = null;

export function loadMapSDK() {
  if (window.kakao?.maps?.LatLng) return Promise.resolve(window.kakao);
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise((resolve, reject) => {
    const failed = () => reject(new Error('지도를 불러오지 못했어요. 인터넷 연결을 확인해 주세요.'));
    const js = document.createElement('script');
    js.src = KAKAO_SDK;
    js.onload = () => {
      if (!window.kakao?.maps?.load) { failed(); return; }
      window.kakao.maps.load(() => resolve(window.kakao));
    };
    js.onerror = failed;
    document.head.appendChild(js);
  });
  sdkPromise.catch(() => { sdkPromise = null; });
  return sdkPromise;
}

// 지도 하나를 만든다. 휠·두 손가락 확대는 꺼서 페이지 스크롤이 지도에 걸리지 않게 하고, +/- 버튼으로 확대한다.
// 돌려주는 객체: relayout() · clear() · addPin({lat, lng, html, className, title, href, z}) · fit(points, level)
export function createMap(kakao, el) {
  const { maps } = kakao;
  const map = new maps.Map(el, { center: new maps.LatLng(...SEOUL), level: 8 });
  map.setZoomable(false);
  map.addControl(new maps.ZoomControl(), maps.ControlPosition.RIGHT);
  let overlays = [];
  return {
    relayout() {
      map.relayout();
    },
    clear() {
      overlays.forEach((o) => o.setMap(null));
      overlays = [];
    },
    addPin({ lat, lng, html, className, title, href, z = 1 }) {
      const node = document.createElement(href ? 'a' : 'div');
      if (href) node.href = href;
      node.className = className;
      node.innerHTML = html;
      if (title) {
        node.title = title;
        node.setAttribute('aria-label', title);
      }
      const o = new maps.CustomOverlay({ position: new maps.LatLng(lat, lng), content: node, xAnchor: 0.5, yAnchor: 0.5, zIndex: z });
      o.setMap(map);
      overlays.push(o);
    },
    // 점이 없으면 서울, 하나면 그 점을 level로, 여러 개면 모두 보이게
    fit(points, level) {
      if (points.length <= 1) {
        map.setLevel(points.length ? level : 8);
        map.setCenter(new maps.LatLng(...(points[0] || SEOUL)));
        return;
      }
      const bounds = new maps.LatLngBounds();
      for (const [a, b] of points) bounds.extend(new maps.LatLng(a, b));
      map.setBounds(bounds, 48, 48, 48, 48);
    },
  };
}

// 소수점 넷째 자리(약 10m)까지만 저장한다
export function roundCoord(v) {
  return Math.round(v * 10000) / 10000;
}

export function isCoord(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

export function distanceM(a, b) {
  const R = 6371000;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

export function walkMinutes(m) {
  return Math.max(1, Math.round((m * DETOUR) / WALK_M_PER_MIN));
}

export function formatDistance(m) {
  return m < 1000 ? `${Math.round(m / 10) * 10}m` : `${(m / 1000).toFixed(1)}km`;
}

// '도보 약 12분' 또는 걷기엔 먼 거리(40분 넘음)는 거리만
export function distanceText(m) {
  const min = walkMinutes(m);
  return min > 40 ? `직선 ${formatDistance(m)}` : `직선 ${formatDistance(m)} · 도보 약 ${min}분`;
}

// 장소 이름·도로명 주소 검색. 먼저 우리 서버 함수(/api/geocode → 카카오)로 찾고,
// 함수가 없거나(키 없음·서버 오류·한도 초과) 연결이 안 되면 OpenStreetMap으로 찾는다.
// type: 'address'(매물 주소) | 'place'(학교·직장 이름). precise: 건물 번호까지 맞았는지
export async function searchPlace(q, type = 'address') {
  let res;
  try {
    res = await fetch(`/api/geocode?${new URLSearchParams({ q, type })}`, { signal: AbortSignal.timeout(8000) });
  } catch {
    return searchOSM(q);
  }
  if (res.ok) {
    const data = await res.json().catch(() => null);
    if (data && Array.isArray(data.results)) {
      return data.results
        .map((r) => ({ name: String(r.name || ''), label: String(r.label || ''), lat: Number(r.lat), lng: Number(r.lng), precise: r.precise === true }))
        .filter((r) => isCoord(r.lat, r.lng));
    }
    return searchOSM(q);
  }
  if (res.status === 400) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || '검색어를 확인해 주세요.');
  }
  return searchOSM(q);
}

// OpenStreetMap Nominatim. 검색어만 보내고, 한국 안에서 5개까지 찾는다.
async function searchOSM(q) {
  const params = new URLSearchParams({ format: 'jsonv2', q, countrycodes: 'kr', limit: '5', 'accept-language': 'ko', addressdetails: '1' });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  let res;
  try {
    res = await fetch(`${SEARCH_URL}?${params}`, { signal: ctrl.signal });
  } catch {
    throw new Error('주소 검색 서버에 연결하지 못했어요. 잠시 뒤 다시 찾아 주세요.');
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`주소 검색이 잠시 안 돼요(HTTP ${res.status}). 잠시 뒤 다시 찾아 주세요.`);
  const data = await res.json();
  if (!Array.isArray(data)) return [];
  return data
    .map((r) => ({
      name: r.name || String(r.display_name || '').split(',')[0],
      label: String(r.display_name || ''),
      lat: Number(r.lat),
      lng: Number(r.lon),
      precise: Boolean(r.address && r.address.house_number) || ['building', 'amenity', 'shop', 'office', 'house'].includes(r.addresstype),
    }))
    .filter((r) => isCoord(r.lat, r.lng));
}
