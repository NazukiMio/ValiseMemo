// Gregorian observance dates in China. Columns are lunar 1/1 (Spring Festival),
// Qingming (the solar term), lunar 5/5 (Dragon Boat), and lunar 8/15 (Mid-Autumn).
// Lunar dates were checked with ICU's Chinese calendar in Asia/Shanghai.
// Qingming uses the Beijing civil date of the Sun's 15° apparent longitude crossing.
// These are single observance dates, independent of statutory days off.
export const CHINESE_HOLIDAY_COLUMNS = {
  春节: 0, 清明: 1, 清明节: 1, 端午: 2, 端午节: 2, 中秋: 3, 中秋节: 3,
} as const;

export const CHINESE_HOLIDAY_DATES: Readonly<Record<number, readonly [string, string, string, string]>> = {
  2020: ['01-25', '04-04', '06-25', '10-01'],
  2021: ['02-12', '04-04', '06-14', '09-21'],
  2022: ['02-01', '04-05', '06-03', '09-10'],
  2023: ['01-22', '04-05', '06-22', '09-29'],
  2024: ['02-10', '04-04', '06-10', '09-17'],
  2025: ['01-29', '04-04', '05-31', '10-06'],
  2026: ['02-17', '04-05', '06-19', '09-25'],
  2027: ['02-07', '04-05', '06-09', '09-15'],
  2028: ['01-26', '04-04', '05-28', '10-03'],
  2029: ['02-13', '04-04', '06-16', '09-22'],
  2030: ['02-02', '04-05', '06-05', '09-12'],
  2031: ['01-23', '04-05', '06-24', '10-01'],
  2032: ['02-11', '04-04', '06-12', '09-19'],
  2033: ['01-31', '04-04', '06-01', '09-08'],
  2034: ['02-19', '04-05', '06-20', '09-27'],
  2035: ['02-08', '04-05', '06-10', '09-16'],
};

// Adjacent lunar dates establish which occurrence is closest at the table edges.
// They are never returned as holiday resolutions.
export const LUNAR_EDGE_DATES: Readonly<Record<number, readonly [string, null, string, string]>> = {
  2019: ['02-05', null, '06-07', '09-13'],
  2036: ['01-28', null, '05-30', '10-04'],
};
