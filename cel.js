const fs = require('fs');
const path = require('path');
const dbPath = path.join(__dirname, 'dados_cel.json');
function getDb() { if(!fs.existsSync(dbPath)) fs.writeFileSync(dbPath,'{}'); return JSON.parse(fs.readFileSync(dbPath,'utf8')); }
function setDb(d) { fs.writeFileSync(dbPath, JSON.stringify(d,null,2)); }

module.exports = function(app) {
  app.post('/cel/gerar', (req,res) => {
    const { token } = req.body;
    if (!token) return res.status(401).json({erro:'sem token'});
    const d = getDb();
    const cod = Math.floor(100000 + Math.random() * 900000).toString();
    d[token] = { cod: cod, celulares: {} };
    setDb(d);
    res.json({ok:true, codigo: cod});
  });
  app.post('/cel/ligar', (req,res) => {
    const { token, codigo, id } = req.body;
    if (!token || !codigo || !id) return res.status(400).json({erro:'faltam dados'});
    const d = getDb();
    const donoToken = Object.keys(d).find(k => d[k].cod === codigo);
    if (!donoToken) return res.status(404).json({erro:'codigo invalido'});
    d[donoToken].celulares[id] = { ultimo: Date.now(), ordens: [] };
    setDb(d);
    res.json({ok:true, dono: donoToken === token});
  });

  app.post('/cel/ping', (req,res) => {
    const { token, id } = req.body;
    const d = getDb();
    const donoToken = Object.keys(d).find(k => d[k].celulares && d[k].celulares[id]);
    if (!donoToken) return res.status(404).json({erro:'nao ligado'});
    d[donoToken].celulares[id].ultimo = Date.now();
    setDb(d);
    res.json({ok:true});
  });

  app.post('/cel/ordem', (req,res) => {
    const { token, id, ordem } = req.body;
    const d = getDb();
    const donoToken = Object.keys(d).find(k => d[k].cod && d[k].celulares[id]);
    if (!donoToken) return res.status(404).json({erro:'nao ligado'});
    Object.keys(d[donoToken].celulares).forEach(k => {
      if (k !== id) d[donoToken].celulares[k].ordens.push(ordem);
    });
    setDb(d);
    res.json({ok:true});
  });

  app.post('/cel/ordens', (req,res) => {
    const { token, id } = req.body;
    const d = getDb();
    const donoToken = Object.keys(d).find(k => d[k].celulares && d[k].celulares[id]);
    if (!donoToken) return res.status(404).json({erro:'nao ligado'});
    const ordens = d[donoToken].celulares[id].ordens || [];
    d[donoToken].celulares[id].ordens = [];
    setDb(d);
    res.json({ok:true, ordens: ordens});
  });
};
