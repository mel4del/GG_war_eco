const sharp = require('sharp');

const WIDTH = 1200;
const HEADER_HEIGHT = 170;
const ROW_HEIGHT = 150;
const PARTS_SECTION_HEIGHT = 230;

const escapeXml = (value) => String(value).replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'
})[character]);

const wrapText = (text, maxLength) => {
  const lines = [];
  for (const word of text.split(/\s+/)) {
    if (lines.length && lines[lines.length - 1].length + word.length + 1 <= maxLength) {
      lines[lines.length - 1] += ` ${word}`;
    } else {
      lines.push(word);
    }
  }
  return lines;
};

const textLines = (text, x, y, maxLength, className) =>
  wrapText(text, maxLength).map((line, index) =>
    `<text x="${x}" y="${y + index * 34}" class="${className}">${escapeXml(line)}</text>`
  ).join('');

async function renderArticleCatalog(articles) {
  const regularArticles = articles.filter(article => article.type !== 'part');
  const partArticles = articles.filter(article => article.type === 'part');
  const partsTop = HEADER_HEIGHT + regularArticles.length * ROW_HEIGHT;
  const height = partsTop + (partArticles.length ? PARTS_SECTION_HEIGHT : 0) + 35;
  const rows = regularArticles.map((article, index) => {
    const top = HEADER_HEIGHT + index * ROW_HEIGHT;
    const missing = article.images.filter(image => !image.path).map(image => image.label);
    return `
      <rect x="30" y="${top}" width="1140" height="140" rx="4" fill="${index % 2 ? '#12336b' : '#173b77'}"/>
      ${textLines(article.label, 260, top + 50, 25, 'name')}
      ${textLines(article.price, 735, top + 50, 28, 'price')}
      ${missing.length ? `<text x="260" y="${top + 125}" class="missing">Image manquante : ${escapeXml(missing.join(', '))}</text>` : ''}
    `;
  }).join('');
  const partCellWidth = 1140 / Math.max(partArticles.length, 1);
  const partsSection = partArticles.length ? `
    <rect x="30" y="${partsTop}" width="1140" height="${PARTS_SECTION_HEIGHT - 10}" rx="4" fill="#102c5d" stroke="#ffc629" stroke-width="2"/>
    <text x="55" y="${partsTop + 38}" class="parts-title">INDIVIDUAL SPARE PARTS &amp; ENGINES</text>
    <text x="55" y="${partsTop + 61}" class="parts-subtitle">AVAILABLE FOR INDIVIDUAL PURCHASE</text>
    ${partArticles.map((article, index) => {
      const left = 38 + index * partCellWidth;
      return `
        <rect x="${left}" y="${partsTop + 75}" width="${partCellWidth - 8}" height="125" rx="3" fill="${index % 2 ? '#12336b' : '#173b77'}"/>
        <text x="${left + 92}" y="${partsTop + 125}" class="part-name">${escapeXml(article.label)}</text>
        <text x="${left + 92}" y="${partsTop + 160}" class="part-price">${escapeXml(article.price)}</text>
      `;
    }).join('')}
  ` : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}">
    <style>
      text { font-family: Arial, sans-serif; fill: #f4f6ff; }
      .eyebrow { font-size: 19px; letter-spacing: 3px; fill: #ffc629; }
      .title { font-size: 48px; font-weight: bold; }
      .heading { font-size: 19px; font-weight: bold; letter-spacing: 2px; fill: #bac9e8; }
      .name { font-size: 25px; font-weight: bold; }
      .price { font-size: 24px; font-weight: bold; fill: #ffc629; }
      .missing { font-size: 19px; fill: #ffc629; }
      .parts-title { font-size: 23px; font-weight: bold; fill: #ffc629; letter-spacing: 1px; }
      .parts-subtitle { font-size: 12px; fill: #bac9e8; letter-spacing: 1px; }
      .part-name { font-size: 20px; font-weight: bold; }
      .part-price { font-size: 20px; font-weight: bold; fill: #ffc629; }
    </style>
    <rect width="100%" height="100%" fill="#0d2451"/>
    <rect x="3" y="3" width="${WIDTH - 6}" height="${height - 6}" fill="none" stroke="#ffc629" stroke-width="6"/>
    <text x="45" y="46" class="eyebrow">GG · WAR ECO</text>
    <text x="45" y="102" class="title">CATALOGUE DES ARTICLES</text>
    <text x="260" y="146" class="heading">ARTICLE</text>
    <text x="735" y="146" class="heading">PRIX</text>
    ${rows}
    ${partsSection}
  </svg>`;

  const overlays = [];
  for (const [row, article] of regularArticles.entries()) {
    const available = article.images.filter(image => image.path);
    for (const [index, image] of available.entries()) {
      const size = available.length > 1 ? 85 : 130;
      const buffer = await sharp(image.path)
        .resize(size, 120, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .grayscale()
        .png()
        .toBuffer();
      overlays.push({
        input: buffer,
        left: available.length > 1 ? 45 + index * 90 : 65,
        top: HEADER_HEIGHT + row * ROW_HEIGHT + 10
      });
    }
  }
  for (const [index, article] of partArticles.entries()) {
    const image = article.images.find(candidate => candidate.path);
    if (!image) continue;
    const buffer = await sharp(image.path)
      .resize(68, 80, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .grayscale()
      .png()
      .toBuffer();
    overlays.push({
      input: buffer,
      left: 48 + index * partCellWidth,
      top: partsTop + 97
    });
  }

  return sharp(Buffer.from(svg)).composite(overlays).png().toBuffer();
}

module.exports = { renderArticleCatalog };
