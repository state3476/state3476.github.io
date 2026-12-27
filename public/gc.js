// GoatCounter（どのページが見られているかを数える。2026-12-27 準備）
// 使い方: GoatCounter でアカウントを作り、下の CODE に自分のコードを入れて push する。
//   例: https://state3476.goatcounter.com なら CODE = "state3476"
// CODE が空のあいだは何もしない。本番のサイト（state3476.github.io）でだけ数える。
// ページは #/prep のようなハッシュで切り替わるので、ハッシュが変わるたびに数える（GoatCounter の SPA の説明のとおり）。
(function () {
  var CODE = "";
  if (!CODE || location.hostname !== "state3476.github.io") return;
  window.goatcounter = { no_onload: true };
  var path = function () {
    // ?now=（表示の試し）は数えない。?c=chat（チャットのリンクから来た）は残す
    var q = location.search.replace(/[?&]now=[^&]*/g, "").replace(/^&/, "?");
    return location.pathname + (q === "?" ? "" : q) + location.hash;
  };
  var send = function () { if (window.goatcounter.count) window.goatcounter.count({ path: path() }); };
  // ボタンが押された回数（例: チャット用のコピー）
  window.gcEvent = function (name) { if (window.goatcounter.count) window.goatcounter.count({ path: name, title: name, event: true }); };
  window.addEventListener("hashchange", send);
  var s = document.createElement("script");
  s.async = true;
  s.src = "//gc.zgo.at/count.js";
  s.setAttribute("data-goatcounter", "https://" + CODE + ".goatcounter.com/count");
  s.onload = send;
  document.head.appendChild(s);
})();
