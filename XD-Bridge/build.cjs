const fs = require('node:fs');
const path = require('node:path');
const read = n => fs.readFileSync(path.join(__dirname,'src',n),'utf8');
const main = ['shape','paint','text','main'].map(n=>read(n+'.js')).join('\n\n');
const panel = read('panel.html').replace('/* ARCHIVE_SOURCE */',()=>read('archive.js')).replace('/* COMPARE_SOURCE */',()=>read('compare.js'));
new Function(main);
new Function(panel.split('<script>')[1].split('</script>')[0]);
fs.writeFileSync(path.join(__dirname,'code.js'),main);
fs.writeFileSync(path.join(__dirname,'ui.html'),panel);
