const { createHash } = require('node:crypto');
const publicImages = require('./public-images.json');

function withExternalImages(html) {
  return html.replace(/(<img\b[^>]*\ssrc=")data:image\/jpeg;base64,([A-Za-z0-9+/=]+)"/gi, (attribute, open, data) => {
    const digest = createHash('sha256').update(data, 'ascii').digest('hex');
    const path = publicImages[digest];
    return path ? open + 'https://practicum.kg' + path + '"' : attribute;
  });
}

module.exports = { withExternalImages };
