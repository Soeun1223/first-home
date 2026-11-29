// 도로명 주소·장소 이름으로 위치 찾기 · 카카오 로컬 API
//
//   GET /api/geocode?q=서울 동대문구 휘경로 20&type=address|place
//     → 200 {results: [{name, label, lat, lng, precise}], source}
//     → 400 잘못된 검색어 · 500 키 없음 · 429 한도 초과 · 504 시간 초과 · 502 카카오 오류
//
// 카카오 키(KAKAO_REST_API_KEY)를 브라우저에 보이지 않게 이 함수가 대신 부릅니다. 검색어는 저장하지 않습니다(lib/geocode.js).
import { handleGeocode } from '../lib/geocode.js';

export default {
  fetch(request) {
    return handleGeocode(request);
  },
};
