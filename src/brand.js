'use strict';

const APP_NAME = '晚风课表';
const LEGACY_APP_NAME = '云枢课表';

function rebrand(value) {
  return typeof value === 'string' ? value.split(LEGACY_APP_NAME).join(APP_NAME) : value;
}

module.exports = { APP_NAME, rebrand };
