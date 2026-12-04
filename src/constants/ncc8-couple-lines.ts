export const COUPLE_LINES: string[] = [
  '💕 Số này có vợ chồng {a} & {b} cùng lên sóng, cả nhà chuẩn bị tinh thần ăn cẩu lương nha 🐶💕',
  '💑 Chồng dẫn, vợ đáp: {a} & {b} cùng cầm mic, nghe là biết thương nhau rồi 🥰',
  '❤️ Số đặc biệt: vợ chồng {a} & {b} song ca, mic hôm nay ngọt hơn mọi khi 🍯',
  '💞 Phu xướng phụ tuỳ: {a} & {b} cùng dẫn số này, ai nghe cẩn thận say nắng nha 💞',
  '🌸 Tuần này sóng NCC8 hồng hơn một chút vì có {a} & {b} 💗',
  '💓 {a} & {b} cùng lên sóng. Kỹ thuật viên nhớ chỉnh mic, đừng để lọt tiếng tim đập nha 💓',
];

export const getRandomCoupleLine = (a: string, b: string): string =>
  COUPLE_LINES[Math.floor(Math.random() * COUPLE_LINES.length)]
    .replace('{a}', a)
    .replace('{b}', b);
