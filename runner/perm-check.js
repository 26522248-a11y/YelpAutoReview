const fs = require('fs'), crypto = require('crypto');
const cred = JSON.parse(fs.readFileSync(process.env.CRED, 'utf8'));
const b64 = o => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const claim = { iss: cred.client_email, scope: 'https://www.googleapis.com/auth/drive', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 600 };
const unsigned = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64(claim);
const jwt = unsigned + '.' + crypto.createSign('RSA-SHA256').update(unsigned).sign(cred.private_key, 'base64url');
(async () => {
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }) });
  const j = await r.json();
  const d = await fetch('https://www.googleapis.com/drive/v3/files/' + process.env.FILE + '/permissions?fields=permissions(id,type,role,emailAddress)', { headers: { authorization: 'Bearer ' + j.access_token } });
  console.log(d.status, (await d.text()).slice(0, 1500));
})();
