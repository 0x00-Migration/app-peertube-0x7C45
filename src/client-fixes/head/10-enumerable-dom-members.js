// In browsers the attributes and methods of DOM interfaces are enumerable (WebIDL), so `for (key in object)` lists
// them. In the Dopame OS page runtime many are not: Event.prototype's `type`, `target`, `preventDefault` …, and every
// method of MutationObserver, IntersectionObserver and FileReader (only some accessors are enumerable). Two libraries
// of the client copy objects that way:
//
// - zone.js (the polyfills module) wraps MutationObserver, WebKitMutationObserver, IntersectionObserver and FileReader
//   with patchClass(), which copies the methods it finds with for...in onto a stand-in class. The stand-ins had no
//   methods: `new MutationObserver(cb).observe` was undefined. The runtime itself makes the page's MutationObserver
//   after load (Frame.followScheme) and threw "TypeError: top.observe is not a function" on every page; the client's
//   own uses (Angular CDK, lazy loading, FileReader for image previews) failed the same way.
// - video.js copies every DOM event with for...in (fixEvent) before looking up its handlers by `event.type`. The copy
//   had no type, so no native event reached the player: `loadstart` never started the autoplay (the player stayed
//   black with no controls), and its buttons and progress bar ignored the mouse.
//
// This runs before every script of the client and makes those members enumerable, as in browsers: the prototypes of
// Event and every *Event interface, and the observer and FileReader classes with their bases (EventTarget). JavaScript's
// own built-ins (Object, Array, Promise …) are not touched.
(function () {
  var done = [];
  function enumerable(proto) {
    for (var p = proto; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      if (done.indexOf(p) >= 0) return;
      done.push(p);
      var keys = Object.getOwnPropertyNames(p);
      for (var k = 0; k < keys.length; k++) {
        if (keys[k] === 'constructor') continue;
        var d = Object.getOwnPropertyDescriptor(p, keys[k]);
        if (!d || d.enumerable || !d.configurable) continue;
        d.enumerable = true;
        Object.defineProperty(p, keys[k], d);
      }
    }
  }
  var names = Object.getOwnPropertyNames(window).filter(function (n) { return /^[A-Z]\w*Event$/.test(n); })
    .concat(['MutationObserver', 'WebKitMutationObserver', 'IntersectionObserver', 'FileReader']);
  for (var i = 0; i < names.length; i++) {
    var C = window[names[i]];
    if (typeof C === 'function' && C.prototype) enumerable(C.prototype);
  }
})();
