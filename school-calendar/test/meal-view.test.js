'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {dishType19} = require('../renderer/meal-view');
test('급식 그림은 복합 메뉴를 과하게 분류하지 않고 알레르기 표기를 무시한다', () => {
  for (const [name,kind] of Object.entries({'잡곡밥 (5.)':'rice','사골국밥':'soup','된장찌개':'soup','달걀말이':'side','깍두기':'kimchi','고구마맛탕':'side','제철 사과':'fruit','카레&돈가스':'plate','알 수 없는 메뉴':'plate'})) assert.equal(dishType19(name),kind,name);
});
