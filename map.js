// 지도: Leaflet + OpenStreetMap 타일(API 키 필요 없음). 필요할 때만 불러옵니다.
// 거리는 직선거리이고, 도보 시간은 직선거리에 1.3배(길 돌아가는 몫)를 곱해 분당 67m로 어림합니다.
'use strict';

const LEAFLET_JS = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
const LEAFLET_JS_SRI = 'sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=';
const LEAFLET_CSS = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
const LEAFLET_CSS_SRI = 'sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=';
const SEARCH_URL = 'https://nominatim.openstreetmap.org/search';

export const SEOUL = [37.5665, 126.978];
export const DETOUR = 1.3;
export const WALK_M_PER_MIN = 67;

let leafletPromise = null;

export function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  if (leafletPromise) return leafletPromise;
  leafletPromise = new Promise((resolve, reject) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = LEAFLET_CSS;
    css.integrity = LEAFLET_CSS_SRI;
    css.crossOrigin = '';
    document.head.appendChild(css);
    const js = document.createElement('script');
    js.src = LEAFLET_JS;
    js.integrity = LEAFLET_JS_SRI;
    js.crossOrigin = '';
    js.onload = () => resolve(window.L);
    js.onerror = () => reject(new Error('지도를 불러오지 못했어요. 인터넷 연결을 확인해 주세요.'));
    document.head.appendChild(js);
  });
  leafletPromise.catch(() => { leafletPromise = null; });
  return leafletPromise;
}

// 지도 하나를 만든다. 스크롤 휠로는 확대하지 않아 페이지 스크롤이 지도에 걸리지 않게 한다.
export function createMap(L, el, onClick) {
  const map = L.map(el, { scrollWheelZoom: false, zoomControl: true }).setView(SEOUL, 12);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
  if (onClick) map.on('click', (e) => onClick(e.latlng));
  return map;
}

// 상세 주소 대신 약 100m 단위로만 저장한다
export function roundCoord(v) {
  return Math.round(v * 1000) / 1000;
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

// 장소 이름 검색(OpenStreetMap Nominatim). 검색어만 보내고, 한국 안에서 5개까지 찾는다.
export async function searchPlace(q) {
  const params = new URLSearchParams({ format: 'jsonv2', q, countrycodes: 'kr', limit: '5', 'accept-language': 'ko' });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  let res;
  try {
    res = await fetch(`${SEARCH_URL}?${params}`, { signal: ctrl.signal });
  } catch {
    throw new Error('장소 검색 서버에 연결하지 못했어요. 지도에서 직접 눌러 찍어 주세요.');
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`장소 검색이 잠시 안 돼요(HTTP ${res.status}). 지도에서 직접 눌러 찍어 주세요.`);
  const data = await res.json();
  if (!Array.isArray(data)) return [];
  return data
    .map((r) => ({ name: r.name || String(r.display_name || '').split(',')[0], label: String(r.display_name || ''), lat: Number(r.lat), lng: Number(r.lon) }))
    .filter((r) => isCoord(r.lat, r.lng));
}
