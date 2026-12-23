/* SPDX-License-Identifier: MIT
   Notepad4 Markdown Preview - 页面侧逻辑

   与 C++ 侧的唯一约定：
     window.__mdpreview.reload(version)   通知页面拉取最新正文
     window.__mdpreview.setTheme(mode)    设置主题（auto / light / dark）
   正文本身始终通过 fetch('/__doc') 获取，不通过脚本字符串传递，
   避免文档内容被当作脚本执行。 */

(function () {
	"use strict";

	var THEME_KEY = "mdpreview.theme";
	var currentVersion = -1;
	var lastChars = 0;   // 当前正文 HTML 长度，供状态刷新时复用
	var contentEl = document.getElementById("content");
	var bannerEl = document.getElementById("banner");
	var toggleEl = document.getElementById("theme-toggle");
	var rendering = false;
	var pendingVersion = -1;

	function applyTheme(mode) {
		var root = document.documentElement;
		if (mode === "light" || mode === "dark") {
			root.setAttribute("data-theme", mode);
		} else {
			root.removeAttribute("data-theme");
			mode = "auto";
		}
		try {
			localStorage.setItem(THEME_KEY, mode);
		} catch (e) {
			/* localStorage 不可用时忽略 */
		}
		if (toggleEl) {
			toggleEl.textContent = mode === "light" ? "☀" : (mode === "dark" ? "☾" : "◐");
			toggleEl.title = "当前主题：" + (mode === "auto" ? "跟随系统" : (mode === "light" ? "浅色" : "深色"));
		}
		return mode;
	}

	function loadTheme() {
		var saved = "auto";
		try {
			saved = localStorage.getItem(THEME_KEY) || "auto";
		} catch (e) {
			saved = "auto";
		}
		return applyTheme(saved);
	}

	function nextTheme(mode) {
		if (mode === "auto") { return "light"; }
		if (mode === "light") { return "dark"; }
		return "auto";
	}

	function showBanner(text) {
		if (!bannerEl) { return; }
		if (text) {
			bannerEl.textContent = text;
			bannerEl.hidden = false;
		} else {
			bannerEl.hidden = true;
			bannerEl.textContent = "";
		}
	}

	// 上一轮用到的高亮结果。编辑时绝大多数代码块没有变化，直接复用即可；
	// 每轮只保留当前文档里的代码块，缓存不会无限增长。
	var highlightCache = new Map();

	function highlightAll() {
		if (typeof window.hljs === "undefined" || !contentEl) {
			return;
		}
		var blocks = contentEl.querySelectorAll("pre > code");
		// 超长文档限制高亮总量，避免一次性消耗过多 CPU 造成滚动卡顿。
		var budget = 400 * 1024;
		var used = new Map();
		for (var i = 0; i < blocks.length; i++) {
			var block = blocks[i];
			var text = block.textContent || "";
			if (budget <= 0) {
				break;
			}
			budget -= text.length;
			if (text.length > 200 * 1024) {
				continue;
			}
			// 语言由 code 或其父级 pre 的 class 决定，两者都要进键。
			var key = block.className + "\n" + block.parentNode.className + "\n" + text;
			var cached = used.get(key) || highlightCache.get(key);
			if (cached) {
				block.innerHTML = cached.html;
				block.className = cached.className;
				block.dataset.highlighted = "yes";
				used.set(key, cached);
				continue;
			}
			try {
				window.hljs.highlightElement(block);
				if (block.dataset.highlighted === "yes") {
					used.set(key, { html: block.innerHTML, className: block.className });
				}
			} catch (e) {
				/* 单个代码块高亮失败不影响整体渲染 */
			}
		}
		highlightCache = used;
	}

	// 每次上报都要遍历全部图片，短时间内的多次加载合并成一次。
	var imageReportTimer = 0;

	function scheduleImageReport() {
		if (imageReportTimer) { return; }
		imageReportTimer = setTimeout(function () {
			imageReportTimer = 0;
			notifyHost(null);
		}, 50);
	}

	// load / error 不冒泡，但会经过捕获阶段，因此在容器上监听一次即可。
	// 本地图片通常是瞬间完成，远程图片要等下载；两者都在此上报，
	// 让宿主能知道"图真的显示出来了"（自动化测试也依赖这个）。
	if (contentEl) {
		contentEl.addEventListener("error", function (event) {
			var image = event.target;
			if (image.tagName !== "IMG") { return; }
			image.setAttribute("data-broken", "1");
			image.title = "图片无法加载：" + (image.getAttribute("src") || "");
			scheduleImageReport();
		}, true);
		contentEl.addEventListener("load", function (event) {
			if (event.target.tagName === "IMG") { scheduleImageReport(); }
		}, true);
	}

	// 统计当前图片的加载状态（不读取图片内容，只读 DOM 状态）。
	function imageStats() {
		var stats = { total: 0, loaded: 0, failed: 0 };
		if (!contentEl) { return stats; }
		var images = contentEl.querySelectorAll("img");
		stats.total = images.length;
		for (var i = 0; i < images.length; i++) {
			var img = images[i];
			if (!img.getAttribute("src") || img.getAttribute("data-blocked")) {
				continue;   // 被安全策略替换掉的图片不计入
			}
			if (img.complete) {
				if (img.naturalWidth > 0) {
					stats.loaded += 1;
				} else {
					stats.failed += 1;
				}
			}
		}
		return stats;
	}

	function applyDoc(html) {
		if (!contentEl) { return; }
		lastChars = html ? html.length : 0;
		var doc = document.documentElement;
		var maxScroll = doc.scrollHeight - window.innerHeight;
		var ratio = maxScroll > 0 ? window.scrollY / maxScroll : 0;

		contentEl.innerHTML = html;

		var newMax = doc.scrollHeight - window.innerHeight;
		if (newMax > 0 && ratio > 0) {
			window.scrollTo(0, Math.min(newMax, Math.round(ratio * newMax)));
		}

		highlightAll();
		notifyHost(html);
		// 正文被整段替换，旧的 <mark> 已随 DOM 一起丢弃，需要重建高亮。
		refreshFind();
	}

	// 页内锚点：目录里的 [文字](#标题) 要跳到对应标题。
	// 自己处理点击而不是依赖浏览器默认行为——内容是通过 innerHTML 注入的，
	// 并且需要在找不到 id 时按文本再兜底匹配一次。
	function decodeHash(hash) {
		if (!hash) { return ""; }
		try {
			return decodeURIComponent(hash);
		} catch (e) {
			return hash;
		}
	}

	function findAnchorTarget(hash) {
		var name = decodeHash(hash.replace(/^#/, ""));
		if (!name) { return null; }

		var direct = document.getElementById(name);
		if (direct) { return direct; }
		// 兼容大小写差异（作者手写目录时常见）
		direct = document.getElementById(name.toLowerCase());
		if (direct) { return direct; }

		// 兜底：把标题文本按同样规则归一化后比较，避免作者手写锚点与
		// GitHub 的 slug 规则有细微出入时点了没反应。
		function normalize(text) {
			return (text || "").toLowerCase()
				.replace(/[\s\u00a0]+/g, "-")
				.replace(/[!"#$%&'()*+,.\/:;<=>?@\[\\\]^`{|}~]/g, "")
				.replace(/[\u2000-\u206f\u2e00-\u2e7f\u3000-\u303f\ufe30-\ufe6f\uff01-\uff65]/g, "")
				.replace(/-+/g, "-")
				.replace(/^-|-$/g, "");
		}
		var wanted = normalize(name);
		if (!wanted) { return null; }
		var headings = contentEl ? contentEl.querySelectorAll("h1,h2,h3,h4,h5,h6") : [];
		for (var i = 0; i < headings.length; i++) {
			if (normalize(headings[i].textContent) === wanted) {
				return headings[i];
			}
		}
		return null;
	}

	function scrollToAnchor(hash, updateLocation) {
		var target = findAnchorTarget(hash);
		if (!target) { return false; }
		target.scrollIntoView({ block: "start" });
		// 给目标一点视觉反馈，避免"点完看不出跳到了哪里"。
		target.classList.remove("anchor-flash");
		void target.offsetWidth;
		target.classList.add("anchor-flash");
		if (updateLocation) {
			try {
				history.replaceState(null, "", hash);
			} catch (e) {
				/* 快照在 file:// 下可能禁止改历史，忽略即可 */
			}
		}
		return true;
	}

	if (contentEl) {
		contentEl.addEventListener("click", function (event) {
			var node = event.target;
			while (node && node !== contentEl && node.tagName !== "A") {
				node = node.parentNode;
			}
			if (!node || node === contentEl || node.tagName !== "A") { return; }
			var href = node.getAttribute("href") || "";
			if (href.charAt(0) !== "#" || href === "#" || href === "#md-blocked-link") {
				return;
			}
			event.preventDefault();
			scrollToAnchor(href, true);
		});
	}

	window.addEventListener("hashchange", function () {
		scrollToAnchor(window.location.hash, false);
	});

	// ------------------------------------------------------------------ 查找
	// 面板内的浏览器加速键是关闭的（AreBrowserAcceleratorKeysEnabled=FALSE），
	// 但主窗口的加速键表会把 Ctrl+F 翻译成编辑器的查找命令，因此实际按键由
	// 宿主拦下后调用 window.__mdpreview.find('open') 通知页面。
	// 页面自身也监听 Ctrl+F：宿主未能拦下时（例如按键来自输入法）仍可用。

	var MAX_FIND_HITS = 3000;
	var embedded = !!(window.chrome && window.chrome.webview);

	var findBar = document.getElementById("find-bar");
	var findInput = document.getElementById("find-input");
	var findCount = document.getElementById("find-count");
	var findCaseBtn = document.getElementById("find-case");
	var findPrevBtn = document.getElementById("find-prev");
	var findNextBtn = document.getElementById("find-next");
	var findCloseBtn = document.getElementById("find-close");

	var findState = {
		open: false,
		query: "",
		caseSensitive: false,
		hits: [],
		current: -1,
		currentEl: null,
		truncated: false,
		timer: 0
	};
	var foundSoFar = 0;

	function clearFindHits() {
		if (contentEl) {
			var marks = contentEl.querySelectorAll("mark.md-find-hit");
			var parents = new Set();
			for (var i = 0; i < marks.length; i++) {
				var mark = marks[i];
				var parent = mark.parentNode;
				if (!parent) { continue; }
				parent.replaceChild(document.createTextNode(mark.textContent || ""), mark);
				parents.add(parent);
			}
			// 每次包裹都会把文本节点一分为三，合并回去避免 DOM 碎片累积。
			parents.forEach(function (parent) { parent.normalize(); });
		}
		findState.hits = [];
		findState.current = -1;
		findState.currentEl = null;
	}

	function collectTextNodes() {
		var nodes = [];
		if (!contentEl) { return nodes; }
		var walker = document.createTreeWalker(contentEl, NodeFilter.SHOW_TEXT, {
			acceptNode: function (node) {
				return /\S/.test(node.nodeValue || "") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
			}
		});
		var node = walker.nextNode();
		while (node) {
			nodes.push(node);
			node = walker.nextNode();
		}
		return nodes;
	}

	// 单个文本节点内的匹配起点（不重叠，与浏览器内建查找一致）。
	function matchOffsets(text, needle, budget) {
		var result = [];
		if (!text || !needle || needle.length > text.length || budget <= 0) { return result; }
		var haystack = text;
		if (!findState.caseSensitive) {
			var lowered = text.toLowerCase();
			// 个别语言的大小写转换会改变长度（例如 'İ' → 'i̇'），偏移量会错位，
			// 这种情况下退化为区分大小写的比较，宁可少匹配也不能包错区间。
			if (lowered.length === text.length) { haystack = lowered; }
		}
		var from = 0;
		while (result.length < budget) {
			var at = haystack.indexOf(needle, from);
			if (at < 0) { break; }
			result.push(at);
			from = at + needle.length;
		}
		return result;
	}

	function wrapMatches(node, offsets, length) {
		var created = [];
		// 从后往前包裹：surroundContents 会把原节点一分为三，前半段仍留在原
		// 节点里，因此更早的偏移量依然有效；反过来做则偏移量会全部错位。
		for (var i = offsets.length - 1; i >= 0; i--) {
			var range = document.createRange();
			range.setStart(node, offsets[i]);
			range.setEnd(node, offsets[i] + length);
			var mark = document.createElement("mark");
			mark.className = "md-find-hit";
			try {
				range.surroundContents(mark);
			} catch (e) {
				continue;   // 区间跨节点时浏览器会拒绝，跳过该项
			}
			created.push(mark);
		}
		created.reverse();
		return created;
	}

	function updateFindCount() {
		if (!findCount) { return; }
		if (!findState.query) {
			findCount.textContent = "0/0";
			if (findInput) { findInput.classList.remove("is-empty"); }
			return;
		}
		var total = findState.hits.length;
		var position = findState.current >= 0 ? (findState.current + 1) : 0;
		findCount.textContent = position + "/" + total + (findState.truncated ? "+" : "");
		if (findInput) {
			if (total === 0) { findInput.classList.add("is-empty"); }
			else { findInput.classList.remove("is-empty"); }
		}
	}

	// 把命中滚到视口内。折叠的 <details> 里的内容没有布局，直接
	// scrollIntoView 会"跳过去了但看不见"，所以先展开祖先再滚。
	function revealHit(el, block) {
		var node = el;
		while (node && node !== contentEl) {
			if (node.tagName === "DETAILS" && !node.open) {
				node.open = true;
			}
			node = node.parentNode;
		}
		var before = window.scrollY;
		try {
			el.scrollIntoView({ block: block || "center", inline: "nearest" });
		} catch (e) {
			el.scrollIntoView();
		}
		// 兜底：scrollIntoView 没生效（或被祖先容器拦下）时自行计算位置，
		// 保证"点了下一个却停在原地"不会发生。正文刷新用的 nearest 模式
		// 故意不做兜底——那里希望保持原位、不要跳。
		if (block !== "nearest" && Math.abs(window.scrollY - before) < 2) {
			var rect = el.getBoundingClientRect();
			var max = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
			var target = before + rect.top - (window.innerHeight - rect.height) / 2;
			target = Math.min(max, Math.max(0, target));
			if (Math.abs(target - before) >= 2) {
				window.scrollTo(0, target);
			}
		}
	}

	function setFindCurrent(index, scrollBlock) {
		var hits = findState.hits;
		if (!hits.length) {
			findState.current = -1;
			findState.currentEl = null;
			updateFindCount();
			return;
		}
		if (index < 0) { index = hits.length - 1; }
		if (index >= hits.length) { index = 0; }
		var el = hits[index];
		if (findState.currentEl && findState.currentEl !== el) {
			findState.currentEl.classList.remove("md-find-hit--current");
		}
		el.classList.add("md-find-hit--current");
		findState.currentEl = el;
		findState.current = index;
		if (scrollBlock) {
			revealHit(el, scrollBlock);
		}
		updateFindCount();
	}

	function runFind(startIndex, scrollBlock) {
		if (!findInput) { return; }
		clearFindHits();
		findState.query = findInput.value || "";
		findState.truncated = false;
		foundSoFar = 0;
		if (!findState.query) {
			updateFindCount();
			return;
		}

		var needle = findState.caseSensitive ? findState.query : findState.query.toLowerCase();
		var nodes = collectTextNodes();
		var hits = [];
		for (var i = 0; i < nodes.length; i++) {
			if (foundSoFar >= MAX_FIND_HITS) {
				findState.truncated = true;
				break;
			}
			var offsets = matchOffsets(nodes[i].nodeValue || "", needle, MAX_FIND_HITS - foundSoFar);
			if (!offsets.length) { continue; }
			var marks = wrapMatches(nodes[i], offsets, needle.length);
			for (var j = 0; j < marks.length; j++) {
				hits.push(marks[j]);
				foundSoFar += 1;
			}
		}
		findState.hits = hits;
		// 命中过多时提前停止包裹，避免超大文档把界面卡住；计数后缀 "+" 表示截断。
		if (foundSoFar >= MAX_FIND_HITS) { findState.truncated = true; }
		setFindCurrent(typeof startIndex === "number" && startIndex >= 0 ? startIndex : 0,
			scrollBlock || "center");
	}

	function openFind() {
		if (!findBar) { return; }
		findBar.hidden = false;
		findState.open = true;
		if (findInput) {
			findInput.focus();
			findInput.select();
		}
		// 关闭时会清掉高亮但保留输入内容，重新打开需要重跑一次。
		if (findInput && findInput.value && !findState.hits.length) {
			runFind(0, "center");
		}
	}

	function closeFind() {
		if (!findBar) { return; }
		findBar.hidden = true;
		if (findState.timer) {
			clearTimeout(findState.timer);
			findState.timer = 0;
		}
		findState.open = false;
		findState.truncated = false;
		clearFindHits();
		findState.query = "";
		if (findInput) {
			findInput.blur();
			findInput.classList.remove("is-empty");
		}
		updateFindCount();
	}

	function stepFind(delta) {
		if (!findState.open) {
			openFind();
			return;
		}
		if (!findState.hits.length) {
			if (findInput && findInput.value) { runFind(0, "center"); }
			return;
		}
		setFindCurrent(findState.current + delta, "center");
	}

	// 正文重新渲染后用同一关键词重跑一次，并尽量停在原来的命中位置。
	function refreshFind() {
		if (!findState.open || !findInput || !findInput.value) { return; }
		var keep = findState.current;
		findState.hits = [];
		findState.currentEl = null;
		runFind(keep, "nearest");
	}

	var composing = false;

	function scheduleFind() {
		if (findState.timer) { clearTimeout(findState.timer); }
		// 大文档每次按键都全量扫描会明显发涩，这里做一次轻量防抖。
		findState.timer = setTimeout(function () {
			findState.timer = 0;
			runFind(0, "center");
		}, 120);
	}

	if (findInput) {
		findInput.addEventListener("input", function (event) {
			// 中文输入法组字期间 value 里是半成品拼音，搜索没有意义，
			// 等 compositionend 再搜，避免候选词一出现就闪 "0/0"。
			if (composing || event.isComposing) { return; }
			scheduleFind();
		});
		findInput.addEventListener("compositionstart", function () { composing = true; });
		findInput.addEventListener("compositionend", function () {
			composing = false;
			scheduleFind();
		});
	}
	if (findBar) {
		// 点按钮时不要把焦点从输入框抢走（否则连点上一个/下一个会中断输入）。
		findBar.addEventListener("mousedown", function (event) {
			if (event.target && event.target.tagName === "BUTTON") {
				event.preventDefault();
			}
		});
	}
	if (findPrevBtn) {
		findPrevBtn.addEventListener("click", function () {
			stepFind(-1);
			if (findInput) { findInput.focus(); }
		});
	}
	if (findNextBtn) {
		findNextBtn.addEventListener("click", function () {
			stepFind(1);
			if (findInput) { findInput.focus(); }
		});
	}
	if (findCloseBtn) {
		findCloseBtn.addEventListener("click", function () { closeFind(); });
	}
	if (findCaseBtn) {
		findCaseBtn.addEventListener("click", function () {
			findState.caseSensitive = !findState.caseSensitive;
			findCaseBtn.setAttribute("aria-pressed", findState.caseSensitive ? "true" : "false");
			if (findInput && findInput.value) { runFind(0, "center"); }
			if (findInput) { findInput.focus(); }
		});
	}

	// 只在 WebView2 内接管 Ctrl+F：导出快照在真实浏览器里打开时，
	// 浏览器自带的查找更完善（能跨元素匹配），不应该被这里替换掉。
	if (embedded) {
		document.addEventListener("keydown", function (event) {
			if (!findBar || event.isComposing) { return; }
			var ctrl = event.ctrlKey || event.metaKey;
			if (ctrl && !event.altKey && (event.key === "f" || event.key === "F")) {
				event.preventDefault();
				openFind();
				return;
			}
			if (event.key === "F3" && !ctrl) {
				event.preventDefault();
				stepFind(event.shiftKey ? -1 : 1);
				return;
			}
			if (event.key === "Escape" && findState.open) {
				event.preventDefault();
				closeFind();
				return;
			}
			if (event.key === "Enter" && event.target === findInput) {
				event.preventDefault();
				stepFind(event.shiftKey ? -1 : 1);
			}
		}, true);
	}

	// 渲染完成后通知宿主：只传长度、版本与图片统计，不传正文。
	function notifyHost(html) {
		try {
			if (window.chrome && window.chrome.webview && window.chrome.webview.postMessage) {
				window.chrome.webview.postMessage({
					type: "rendered",
					version: currentVersion,
					chars: html ? html.length : lastChars,
					images: imageStats()
				});
			}
		} catch (e) {
			/* 非 WebView2 环境（例如浏览器快照）忽略 */
		}
	}

	async function refreshMeta() {
		try {
			var response = await fetch("/__meta", { cache: "no-store" });
			if (!response.ok) { return; }
			var meta = await response.json();
			document.title = meta.title ? (meta.title + (meta.modified ? " *" : "") + " - Markdown 预览") : "Markdown 预览";
			showBanner(meta.error || "");
		} catch (e) {
			/* 元数据失败不影响正文 */
		}
	}

	async function reload(version) {
		if (typeof version === "number" && version === currentVersion) {
			return;
		}
		// 迟到的旧版本请求直接丢弃（C++ 侧也可能因重启而回退版本号）。
		if (typeof version === "number" && version < currentVersion) {
			return;
		}
		if (rendering) {
			pendingVersion = (typeof version === "number") ? version : pendingVersion;
			return;
		}
		rendering = true;
		try {
			var query = "/__doc?ts=" + Date.now();
			var response = await fetch(query, { cache: "no-store" });
			var html = await response.text();
			if (typeof version === "number") {
				currentVersion = version;
			}
			applyDoc(html);
			await refreshMeta();
		} catch (e) {
			showBanner("预览更新失败：" + e);
		} finally {
			rendering = false;
			if (pendingVersion >= 0 && pendingVersion !== currentVersion) {
				var next = pendingVersion;
				pendingVersion = -1;
				reload(next);
			}
		}
	}

	window.__mdpreview = {
		reload: reload,
		setTheme: function (mode) { applyTheme(mode); },
		refreshMeta: refreshMeta,
		// 宿主转发来的查找命令：open / next / prev / close。
		find: function (action) {
			if (action === "next") { stepFind(1); }
			else if (action === "prev") { stepFind(-1); }
			else if (action === "close") { closeFind(); }
			else { openFind(); }
		}
	};

	if (toggleEl) {
		var mode = loadTheme();
		toggleEl.addEventListener("click", function () {
			mode = nextTheme(mode);
			applyTheme(mode);
		});
	} else {
		loadTheme();
	}

	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", function () { reload(0); });
	} else {
		// 脚本被延迟注入时 DOMContentLoaded 已经过去，直接拉取。
		reload(0);
	}
})();
