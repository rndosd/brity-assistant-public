'use strict';
// Match only known dish endings. Unrecognized dishes keep their original text and a plate.
function dishType19(name){
 const s=String(name).replace(/\([\d.,\s]+\)/g,'').replace(/[\s*★☆·]+/g,'')
 if(/[&+\/]/.test(s))return 'plate'
 if(!/국밥$/.test(s)&&/(밥|비빔밥|볶음밥|덮밥|죽|라이스)$/.test(s))return 'rice'
 if(/(국|국물|찌개|전골|국밥|스프|수프|[가-힣]탕)$/.test(s)&&!/(맛탕|설탕|사탕|탕수육|닭볶음탕)$/.test(s))return 'soup'
 if(/^(친환경|제철|조각|국산|유기농|무농약)?(과일|귤|감귤|샤인머스캣|딸기|사과|배|포도|바나나|오렌지|수박|키위|참외|멜론|복숭아|한라봉|파인애플|토마토|방울토마토)$/.test(s))return 'fruit'
 if(/(김치|깍두기|겉절이|석박지|섞박지)$/.test(s))return 'kimchi'
 if(/(볶음|무침|말이|부침|구이|조림|나물|장아찌|돈까스|돈가스|찜|[가-힣]전|튀김|불고기|탕수육|샐러드|맛탕)$/.test(s))return 'side'
 return 'plate'
}
const dishIcons19={"rice":"<path d=\"M4 15q0-5 4-6 1-4 5-3 3-4 7 0 5-1 5 4 3 0 3 5\" fill=\"#fffaf1\" stroke=\"#a8a49a\" stroke-width=\"1.5\"/><path d=\"M3 14h26c-1 8-6 12-13 12S4 22 3 14\" fill=\"#689fc4\"/><path d=\"M11 27h10M6 17h20\" stroke=\"#396d99\" stroke-width=\"2\" stroke-linecap=\"round\"/>","soup":"<path d=\"M10 10c3-3-2-4 0-7m6 7c3-3-2-4 0-7m6 7c3-3-2-4 0-7\" fill=\"none\" stroke=\"#dc8c52\" stroke-width=\"2\" stroke-linecap=\"round\"/><path d=\"M2 16h28q-2 11-14 11T2 16\" fill=\"#bc6447\"/><ellipse cx=\"16\" cy=\"16\" rx=\"14\" ry=\"5\" fill=\"#ffdeb0\"/><ellipse cx=\"16\" cy=\"17\" rx=\"11\" ry=\"3\" fill=\"#db8c3e\"/>","side":"<ellipse cx=\"16\" cy=\"22\" rx=\"15\" ry=\"8\" fill=\"#81a9ab\"/><ellipse cx=\"16\" cy=\"20\" rx=\"15\" ry=\"8\" fill=\"#fff7e1\" stroke=\"#c7cfc7\"/><path d=\"M5 19Q0 8 10 11Q13 1 18 10Q24 4 26 12Q34 12 25 21Z\" fill=\"#5b9d48\"/><path d=\"M9 14 4 11m8-1 2-3m9 6 4-3\" stroke=\"#a2cb5e\" stroke-width=\"3\" stroke-linecap=\"round\"/><g transform=\"rotate(-17 16 17)\"><rect x=\"6\" y=\"10\" width=\"20\" height=\"11\" rx=\"5\" fill=\"#b44c19\"/><rect x=\"6\" y=\"9\" width=\"20\" height=\"8\" rx=\"4\" fill=\"#f9952c\"/><rect x=\"4\" y=\"15\" width=\"22\" height=\"11\" rx=\"5\" fill=\"#cf5c18\"/><rect x=\"4\" y=\"14\" width=\"22\" height=\"9\" rx=\"4\" fill=\"#ffba3c\"/><path d=\"M7 19Q11 14 16 18t8-1\" fill=\"none\" stroke=\"#fff2a6\" stroke-width=\"2.2\"/><path d=\"m10 11 4 0m4 0 2 1\" stroke=\"#ffe6a0\" stroke-width=\"2\" stroke-linecap=\"round\"/><circle cx=\"18\" cy=\"19\" r=\"1.5\" fill=\"#ed6630\"/><circle cx=\"11\" cy=\"21\" r=\"1.4\" fill=\"#528a38\"/></g>","fruit":"<path d=\"M4 19a12 12 0 0 0 24 0Z\" fill=\"#ffcc7a\"/><path d=\"M8 19a8 8 0 0 0 16 0Z\" fill=\"#ed904a\"/><path d=\"M15 15C-1 16 1 2 15 15M15 14Q15 2 25 4q-1 10-10 10\" fill=\"#6d9f53\"/><circle cx=\"10\" cy=\"19\" r=\"7\" fill=\"#ed796b\"/><circle cx=\"22\" cy=\"18\" r=\"8\" fill=\"#f5ad3f\"/><path d=\"m19 16 2-2M7 18l2-2\" stroke=\"#fff1cb\" stroke-linecap=\"round\" stroke-width=\"2\"/>","plate":"<circle cx=\"16\" cy=\"16\" r=\"12\" fill=\"#e4e6e7\" stroke=\"#96a3a9\"/><circle cx=\"16\" cy=\"16\" r=\"8\" fill=\"white\" stroke=\"#abb6bb\" stroke-width=\"1.5\"/>","kimchi":"<ellipse cx=\"16\" cy=\"22\" rx=\"15\" ry=\"8\" fill=\"#93aebc\"/><ellipse cx=\"16\" cy=\"20\" rx=\"15\" ry=\"8\" fill=\"#fff4de\" stroke=\"#d9cbbd\"/><path d=\"M5 20q-3-7 5-8l-2-3q5-6 10 1 3-6 8-1l-2 5q9 4 1 9-11 6-20-3\" fill=\"#be3820\"/><path d=\"M5 16q4 0 7-6l10 3 5 5-8 5-10-2Z\" fill=\"#ff6b39\"/><path d=\"M8 17q4 2 8-3t9 3M10 21q4 2 11-2M11 10q1-3 6 0\" stroke=\"#ffb672\" fill=\"none\" stroke-width=\"2.4\" stroke-linecap=\"round\"/><path d=\"m9 11 5 2m4-2 6-3\" stroke=\"#55913e\" stroke-width=\"3.4\" stroke-linecap=\"round\"/><path d=\"m14 18 1 0m6-4 1 1m-5 7 1 0\" stroke=\"#fff8d3\" stroke-width=\"1.8\" stroke-linecap=\"round\"/>"}
function mealRow(name) {
  const row = document.createElement('li');
  const icon = document.createElementNS('http://www.w3.org/2000/svg','svg');
  icon.setAttribute('aria-hidden','true');
  icon.setAttribute('viewBox','0 0 32 32');
  icon.innerHTML = dishIcons19[dishType19(name)];
  const label = document.createElement('span');
  label.textContent = name;
  row.append(icon,label);
  return row;
}
if (typeof module !== 'undefined') module.exports = {dishType19};
