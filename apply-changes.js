// apply-changes.js  -  run from the project root (D:\\Projects\\GM-CRM):   node apply-changes.js
// Adds: (1) old credit on the Review screen of "Add Daily Plan", (2) Camera / Gallery chooser for bill photos.
// Safe to run twice. A file it does not recognise is left untouched and reported as FAILED.
// Review the result with  git diff  - undo one file with  git checkout -- <file>
const fs = require("fs");
const path = require("path");

const PHOTO_CHOOSE = "/* Photo chooser: asks \"Take photo\" or \"Choose from gallery\" before opening a file input.\n   Usage: gmPickPhoto(fileInput)  (the input must be type=\"file\" accept=\"image/*\"). */\n(function () {\n  window.gmPickPhoto = function (input) {\n    if (!input || document.getElementById(\"gmPhotoSheet\")) return;\n    var ov = document.createElement(\"div\");\n    ov.id = \"gmPhotoSheet\";\n    ov.setAttribute(\"role\", \"dialog\");\n    ov.setAttribute(\"aria-modal\", \"true\");\n    ov.style.cssText =\n      \"position:fixed;inset:0;z-index:100000;background:rgba(15,23,42,.55);display:flex;align-items:flex-end;justify-content:center\";\n    var sh = document.createElement(\"div\");\n    sh.style.cssText =\n      \"width:100%;max-width:480px;background:var(--card,#fff);color:var(--text,#0f172a);border-radius:20px 20px 0 0;padding:16px 16px calc(16px + env(safe-area-inset-bottom,0px));font-family:Inter,system-ui,sans-serif\";\n    var btn =\n      \"display:flex;align-items:center;justify-content:center;gap:10px;width:100%;height:52px;margin-top:10px;border-radius:14px;font:700 15px Inter,system-ui,sans-serif;cursor:pointer;\";\n    sh.innerHTML =\n      '<div style=\"font:800 17px Inter,system-ui,sans-serif;margin-bottom:2px\">Add photo</div>' +\n      '<button type=\"button\" data-k=\"cam\" style=\"' + btn + 'border:0;background:var(--primary,#0f766e);color:var(--on-primary,#fff)\">\ud83d\udcf7 Take photo</button>' +\n      '<button type=\"button\" data-k=\"gal\" style=\"' + btn + 'border:1.5px solid var(--border,#e2e8f0);background:var(--card,#fff);color:var(--text,#0f172a)\">\ud83d\uddbc Choose from gallery</button>' +\n      '<button type=\"button\" data-k=\"no\" style=\"' + btn + 'height:44px;border:0;background:none;color:var(--muted,#64748b);font-weight:600\">Cancel</button>';\n    ov.appendChild(sh);\n    function close() { if (ov.parentNode) ov.parentNode.removeChild(ov); }\n    ov.addEventListener(\"click\", function (e) {\n      if (e.target === ov) return close();\n      var k = e.target.closest && e.target.closest(\"button\");\n      k = k && k.getAttribute(\"data-k\");\n      if (!k) return;\n      close();\n      if (k === \"cam\") input.setAttribute(\"capture\", \"environment\");\n      else if (k === \"gal\") input.removeAttribute(\"capture\");\n      else return;\n      input.click();\n    });\n    document.body.appendChild(ov);\n  };\n})();\n";
const EDITS = [
 {
  "file": "shared/plan-dialogs.js",
  "skipIf": "function paintCredit",
  "pairs": [
   {
    "find": "<th class=\"r\">Items</th><th class=\"r\">Amount</th></tr></thead><tbody>' +\n        rv.list\n          .map(function (s, i) {\n            return (",
    "replace": "<th class=\"r\">Items</th><th class=\"r\">Amount</th><th class=\"r\">Old credit</th></tr></thead><tbody>' +\n        rv.list\n          .map(function (s, i) {\n            var firstOfShop = !seenCr[s.code];\n            seenCr[s.code] = 1;\n            return ("
   },
   {
    "find": "              '</td><td class=\"r\">' +\n              R(s.amount) +\n              \"</td></tr>\"\n            );",
    "replace": "              '</td><td class=\"r\">' +\n              R(s.amount) +\n              '</td><td class=\"r apcr-c\" data-crc=\"' + esc(s.code) + '\"' + (firstOfShop ? ' data-first=\"1\"' : \"\") + \"></td></tr>\" +\n              (firstOfShop\n                ? '<tr class=\"apcr-r\" data-crr=\"' + esc(s.code) + '\" style=\"display:none\"><td colspan=\"7\" class=\"apcr-d\"></td></tr>'\n                : \"\")\n            );"
   },
   {
    "find": "      DP.$(\"apReview\").innerHTML =\n        '<div class=\"dpw-sums\">' +",
    "replace": "      var seenCr = {};\n      DP.$(\"apReview\").innerHTML =\n        '<div class=\"dpw-sums\">' +"
   },
   {
    "find": "        \"</tbody></table></div>\" +\n        '<div class=\"dp-tot\"><span class=\"mu\">' +",
    "replace": "        \"</tbody></table></div>\" +\n        '<div id=\"apCredit\"></div>' +\n        '<div class=\"dp-tot\"><span class=\"mu\">' +"
   },
   {
    "find": "        \"</span><span>Total <b>\" +\n        R(tot) +\n        \"</b></span></div>\";\n    }\n    function showDone(p) {",
    "replace": "        \"</span><span>Total <b>\" +\n        R(tot) +\n        \"</b></span></div>\";\n      paintCredit(rv.list);\n      loadCredit(rv.list);\n    }\n    /* Old credit: unpaid bills of earlier days for the shops in this plan, shown on Review so the office can hand\n       those bills to the delivery person, who collects the old payment when visiting the shop. */\n    var creditList = [],\n      creditBusy = {};\n    st.credit = {};\n    st.crOpen = {};\n    function crStyle() {\n      if (document.getElementById(\"apcrCss\")) return;\n      var el = document.createElement(\"style\");\n      el.id = \"apcrCss\";\n      el.textContent =\n        \".apcr-pill{display:inline-flex;gap:6px;align-items:center;padding:5px 11px;border-radius:99px;border:1px solid #f4cf94;background:transparent;color:#b45309;font:700 12.5px Inter,sans-serif;white-space:nowrap;cursor:pointer}\" +\n        \".apcr-t{width:100%;border-collapse:collapse;margin:2px 0 8px;border:1px solid var(--border,#e2e8f0);border-radius:10px;overflow:hidden}\" +\n        \".apcr-t th{font:700 10.5px Inter,sans-serif;color:var(--muted,#64748b);text-align:left;padding:7px 8px;background:var(--t-primary,#f4f7f9);border-bottom:1px solid var(--border,#e2e8f0);text-transform:none;letter-spacing:0}\" +\n        \".apcr-t td{padding:7px 8px;font:500 12.5px Inter,sans-serif;border-bottom:1px solid var(--border,#eef2f6);border-top:0;vertical-align:middle}\" +\n        \".apcr-t tr:last-child td{border-bottom:0}\" +\n        \".apcr-t .r{text-align:right}.apcr-t .mu{color:var(--muted,#94a3b8)}\" +\n        \".apcr-d{padding:4px 0 6px!important;border:0!important}\" +\n        \".dp-table .apcr-t{display:table}.dp-table .apcr-t thead{display:table-header-group}.dp-table .apcr-t tbody{display:table-row-group}.dp-table .apcr-t tr{display:table-row;padding:0;border:0}.dp-table .apcr-t td,.dp-table .apcr-t th{display:table-cell;grid-column:auto}\" +\n        \"@media(max-width:700px){.apcr-t th,.apcr-t td{padding:6px 4px;font-size:11px}.apcr-t th{font-size:9.5px}.apcr-c{grid-column:2/-1;justify-self:start}.apcr-d{grid-column:1/-1}}\";\n      document.head.appendChild(el);\n    }\n    function dmy(d) {\n      var q = /^(\\d{4})-(\\d{2})-(\\d{2})/.exec(String(d || \"\"));\n      return q ? q[3] + \"/\" + q[2] + \"/\" + q[1] : \"\";\n    }\n    function lastPaid(x) {\n      var p = (x.payments || []).filter(function (y) {\n        return y && (y.status === \"approved\" || y.status === \"pending_approval\");\n      });\n      return p.length ? p[p.length - 1] : null;\n    }\n    function oldBillsOf(code, planInv) {\n      return (st.credit[code] || [])\n        .filter(function (x) {\n          return Number(x.outstanding) > 0 && !(planInv[code] || {})[String(x.invoice_no).trim().toLowerCase()];\n        })\n        .sort(function (a, b) {\n          return String(a.invoice_date || \"\").localeCompare(String(b.invoice_date || \"\"));\n        });\n    }\n    function paintCredit(list) {\n      creditList = list || creditList;\n      crStyle();\n      var planInv = {},\n        codes = [],\n        seen = {},\n        shops = 0,\n        bills = 0,\n        total = 0;\n      creditList.forEach(function (s) {\n        (planInv[s.code] = planInv[s.code] || {})[String(s.inv).trim().toLowerCase()] = 1;\n        if (!seen[s.code]) {\n          seen[s.code] = 1;\n          codes.push(s.code);\n        }\n      });\n      codes.forEach(function (code) {\n        var cell = api.q('[data-crc=\"' + code + '\"][data-first=\"1\"]'),\n          det = api.q('[data-crr=\"' + code + '\"]'),\n          d = st.credit[code];\n        if (!cell) return;\n        if (det) det.style.display = \"none\";\n        if (d === undefined) {\n          cell.innerHTML = '<span class=\"mu\">...</span>';\n          return;\n        }\n        if (d === null) {\n          cell.innerHTML = '<span class=\"mu\" title=\"Could not check old credit\">?</span>';\n          return;\n        }\n        var open = oldBillsOf(code, planInv);\n        if (!open.length) {\n          cell.innerHTML = '<span class=\"mu\">-</span>';\n          return;\n        }\n        var sum = open.reduce(function (a, x) {\n          return a + Number(x.outstanding || 0);\n        }, 0);\n        shops++;\n        bills += open.length;\n        total += sum;\n        var on = !!st.crOpen[code];\n        cell.innerHTML =\n          '<button type=\"button\" class=\"apcr-pill\">' +\n          open.length + (open.length > 1 ? \" bills\" : \" bill\") + \" \\u00b7 \" + R(sum) + \" \" + (on ? \"\\u25b4\" : \"\\u25be\") +\n          \"</button>\";\n        cell.firstChild.onclick = function () {\n          st.crOpen[code] = !st.crOpen[code];\n          paintCredit();\n        };\n        if (det && on) {\n          det.style.display = \"\";\n          det.firstChild.innerHTML =\n            '<table class=\"apcr-t\"><thead><tr><th>Invoice no</th><th>Date</th><th class=\"r\">Amount</th><th class=\"r\">Last collected</th><th class=\"r\">Collected date</th></tr></thead><tbody>' +\n            open\n              .map(function (x) {\n                var lp = lastPaid(x);\n                return (\n                  \"<tr><td><b>\" + esc(x.invoice_no) + \"</b></td><td>\" + esc(dmy(x.invoice_date)) +\n                  '</td><td class=\"r\"><b>' + R(Number(x.outstanding || 0)) + '</b></td><td class=\"r\">' +\n                  (lp ? R(Number(lp.amount || 0)) + (lp.status === \"pending_approval\" ? ' <span class=\"mu\">(pending)</span>' : \"\") : '<span class=\"mu\">-</span>') +\n                  '</td><td class=\"r\">' + (lp && dmy(lp.at) ? esc(dmy(lp.at)) : '<span class=\"mu\">-</span>') + \"</td></tr>\"\n                );\n              })\n              .join(\"\") +\n            \"</tbody></table>\";\n        }\n      });\n      var box = DP.$(\"apCredit\"),\n        w = DP.workerById(wp && wp.get()) || {};\n      if (box)\n        box.innerHTML =\n          (shops\n            ? '<div style=\"display:flex;justify-content:space-between;align-items:center;gap:10px;margin-top:12px;padding:12px 16px;border-radius:14px;border:1.5px solid #f59e0b\"><div><b>Old credit to collect</b> <span class=\"mu\">\\u00b7 ' +\n              shops + (shops > 1 ? \" shops\" : \" shop\") + \" \\u00b7 \" + bills + (bills > 1 ? \" bills\" : \" bill\") +\n              \" \\u00b7 give to \" + esc(w.name || \"the delivery person\") +\n              '</span></div><b style=\"color:#b45309;font-size:18px;white-space:nowrap\">' + R(total) + \"</b></div>\"\n            : \"\") +\n          '<div class=\"mu\" style=\"margin-top:10px;font-size:12.5px;line-height:1.4\">Think a shop is missing an old invoice? Please update it in <a href=\"accounts.html\" target=\"_blank\" rel=\"noopener\" style=\"color:var(--primary,#0f766e);font-weight:700;text-decoration:underline\">Accounts &amp; Ledger</a> as soon as possible to keep the ledger neat and clean.</div>';\n    }\n    function loadCredit(list) {\n      var codes = [],\n        seen = {};\n      list.forEach(function (s) {\n        if (!s.code || seen[s.code]) return;\n        seen[s.code] = 1;\n        if (st.credit[s.code] === undefined && !creditBusy[s.code]) codes.push(s.code);\n      });\n      var next = 0;\n      function one() {\n        if (next >= codes.length) return;\n        var code = codes[next++];\n        creditBusy[code] = 1;\n        fetch(\"/api/accounts/customers/\" + encodeURIComponent(code) + \"/invoices\", {\n          credentials: \"same-origin\",\n          cache: \"no-store\",\n        })\n          .then(function (r) {\n            return r.ok ? r.json() : null;\n          })\n          .then(function (d) {\n            st.credit[code] = d && d.invoices ? d.invoices : null;\n          })\n          .catch(function () {\n            st.credit[code] = null;\n          })\n          .then(function () {\n            delete creditBusy[code];\n            paintCredit();\n            one();\n          });\n      }\n      for (var i = 0; i < 4; i++) one(); // a few shops at a time\n    }\n    function showDone(p) {"
   }
  ]
 },
 {
  "file": "sales/collect-sheet.html",
  "skipIf": "gmPickPhoto",
  "pairs": [
   {
    "find": "<script src=\"../shared/dropdown.js\"></script>",
    "replace": "<script src=\"../shared/dropdown.js\"></script><script src=\"../shared/photo-choose.js\"></script>"
   },
   {
    "find": "b.onclick=function(){f.click()};",
    "replace": "b.onclick=function(){gmPickPhoto(f)};"
   }
  ]
 },
 {
  "file": "worker/collect-sheet.html",
  "skipIf": "gmPickPhoto",
  "pairs": [
   {
    "find": "<script src=\"../shared/theme.js\"></script>\n<script>",
    "replace": "<script src=\"../shared/theme.js\"></script>\n<script src=\"../shared/photo-choose.js\"></script>\n<script>"
   },
   {
    "find": "b.onclick = function () { f.click(); };",
    "replace": "b.onclick = function () { gmPickPhoto(f); };"
   }
  ]
 },
 {
  "file": "worker/delivery.html",
  "skipIf": "gmPickPhoto",
  "pairs": [
   {
    "find": "    <script src=\"../shared/visit.js\"></script>",
    "replace": "    <script src=\"../shared/visit.js\"></script>\n    <script src=\"../shared/photo-choose.js\"></script>"
   },
   {
    "find": "      // Photo Input feedback\n      document\n        .getElementById(\"modalPhotoInput\")",
    "replace": "      // Proof photo: ask Camera or Gallery first (the label would open the file picker directly)\n      document\n        .querySelector('label[for=\"modalPhotoInput\"]')\n        .addEventListener(\"click\", function (e) {\n          e.preventDefault();\n          gmPickPhoto(document.getElementById(\"modalPhotoInput\"));\n        });\n\n      // Photo Input feedback\n      document\n        .getElementById(\"modalPhotoInput\")"
   }
  ]
 }
];

let failed = 0;
function readNorm(f) {
  const raw = fs.readFileSync(f, "utf8");
  return { text: raw.replace(/\r\n/g, "\n"), crlf: raw.includes("\r\n") };
}
function writeBack(f, text, crlf) {
  fs.writeFileSync(f, crlf ? text.replace(/\n/g, "\r\n") : text, "utf8");
}

// 1) new shared file
{
  const f = path.join("shared", "photo-choose.js");
  if (!fs.existsSync("shared")) { console.log("FAILED    shared/ folder not found - run this from the project root"); process.exit(1); }
  if (fs.existsSync(f) && fs.readFileSync(f, "utf8").includes("gmPickPhoto")) console.log("already   " + f);
  else { fs.writeFileSync(f, PHOTO_CHOOSE, "utf8"); console.log("created   " + f); }
}

// 2) edits to existing files
for (const e of EDITS) {
  if (!fs.existsSync(e.file)) { console.log("MISSING   " + e.file); failed++; continue; }
  const { text, crlf } = readNorm(e.file);
  if (text.includes(e.skipIf)) { console.log("already   " + e.file); continue; }
  let out = text, bad = null;
  for (const p of e.pairs) {
    const n = out.split(p.find).length - 1;
    if (n !== 1) { bad = p.find.slice(0, 60).replace(/\n/g, " "); break; }
    out = out.replace(p.find, () => p.replace);
  }
  if (bad) { console.log("FAILED    " + e.file + "  (did not find: " + bad + ")  - file left unchanged, send it to Claude"); failed++; continue; }
  writeBack(e.file, out, crlf);
  console.log("changed   " + e.file);
}
console.log(failed ? "\nDone with " + failed + " problem(s). Nothing was broken: failed files were not touched." : "\nAll done. Now run:  npm test");
