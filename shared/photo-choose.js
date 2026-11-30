/* Photo chooser: asks "Take photo" or "Choose from gallery" before opening a file input.
   Usage: gmPickPhoto(fileInput)  (the input must be type="file" accept="image/*"). */
(function () {
  window.gmPickPhoto = function (input) {
    if (!input || document.getElementById("gmPhotoSheet")) return;
    var ov = document.createElement("div");
    ov.id = "gmPhotoSheet";
    ov.setAttribute("role", "dialog");
    ov.setAttribute("aria-modal", "true");
    ov.style.cssText =
      "position:fixed;inset:0;z-index:100000;background:rgba(15,23,42,.55);display:flex;align-items:flex-end;justify-content:center";
    var sh = document.createElement("div");
    sh.style.cssText =
      "width:100%;max-width:480px;background:var(--card,#fff);color:var(--text,#0f172a);border-radius:20px 20px 0 0;padding:16px 16px calc(16px + env(safe-area-inset-bottom,0px));font-family:Inter,system-ui,sans-serif";
    var btn =
      "display:flex;align-items:center;justify-content:center;gap:10px;width:100%;height:52px;margin-top:10px;border-radius:14px;font:700 15px Inter,system-ui,sans-serif;cursor:pointer;";
    sh.innerHTML =
      '<div style="font:800 17px Inter,system-ui,sans-serif;margin-bottom:2px">Add photo</div>' +
      '<button type="button" data-k="cam" style="' + btn + 'border:0;background:var(--primary,#0f766e);color:var(--on-primary,#fff)">📷 Take photo</button>' +
      '<button type="button" data-k="gal" style="' + btn + 'border:1.5px solid var(--border,#e2e8f0);background:var(--card,#fff);color:var(--text,#0f172a)">🖼 Choose from gallery</button>' +
      '<button type="button" data-k="no" style="' + btn + 'height:44px;border:0;background:none;color:var(--muted,#64748b);font-weight:600">Cancel</button>';
    ov.appendChild(sh);
    function close() { if (ov.parentNode) ov.parentNode.removeChild(ov); }
    ov.addEventListener("click", function (e) {
      if (e.target === ov) return close();
      var k = e.target.closest && e.target.closest("button");
      k = k && k.getAttribute("data-k");
      if (!k) return;
      close();
      if (k === "cam") input.setAttribute("capture", "environment");
      else if (k === "gal") input.removeAttribute("capture");
      else return;
      input.click();
    });
    document.body.appendChild(ov);
  };
})();
