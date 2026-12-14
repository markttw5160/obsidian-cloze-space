'use strict';

const { Plugin, PluginSettingTab, Setting, ItemView, Modal, Notice, MarkdownRenderChild, editorInfoField } = require('obsidian');
const { Decoration, ViewPlugin } = require('@codemirror/view');
const { StateEffect } = require('@codemirror/state');
const { createHash } = require('node:crypto');

const VIEW_TYPE = 'cloze-space-view';
const styles = { solid: '纯色', blur: '模糊', line: '挖空线' };
const recallOptions = [['again', '没想起', 1], ['partial', '部分想起', 3], ['good', '想起', 7]];
const refreshEffect = StateEffect.define();

function localDate(days = 0) {
    const date = new Date();
    date.setDate(date.getDate() + days);
    return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
}

function normalize(text) { return text.replace(/\r\n/g, '\n'); }
function digest(text) { return createHash('sha256').update(text).digest('hex'); }

function occurrences(text, quote) {
    const offsets = [];
    if (!quote) return offsets;
    for (let from = text.indexOf(quote); from !== -1; from = text.indexOf(quote, from + 1)) offsets.push(from);
    return offsets;
}

function headingAt(text, offset) {
    let heading = '';
    let inFence = false;
    for (const line of text.slice(0, offset).split('\n').slice(0, -1)) {
        if (/^\s*(?:\x60{3,}|~{3,})/.test(line)) inFence = !inFence;
        if (!inFence && /^#{1,6}\s/.test(line)) heading = line.trim();
    }
    return heading;
}

function makeAnchor(text, from, to) {
    const quote = text.slice(from, to);
    return {
        from, to, quote, signature: digest(text),
        before: text.slice(Math.max(0, from - 64), from),
        after: text.slice(to, to + 64),
        heading: headingAt(text, from),
        repeats: occurrences(text, quote).length,
    };
}

function resolveAnchor(anchor, text, signature) {
    if (!anchor?.quote) return null;
    const { quote, before, after, heading } = anchor;
    if (signature === anchor.signature && text.slice(anchor.from, anchor.to) === quote) return [anchor.from, anchor.to];
    const offsets = occurrences(text, quote);
    if (!offsets.length) return null;
    const candidates = offsets.map((start) => {
        const end = start + quote.length;
        const left = before.slice(-Math.min(24, before.length));
        const right = after.slice(0, Math.min(24, after.length));
        const beforeMatch = !!left && text.slice(0, start).endsWith(left);
        const afterMatch = !!right && text.startsWith(right, end);
        const sameHeading = headingAt(text, start) === heading;
        const contextMatches = Number(beforeMatch) + Number(afterMatch);
        return { start, end, contextMatches, score: contextMatches * 3 + Number(sameHeading) };
    }).sort((a, b) => b.score - a.score);
    const best = candidates[0];
    if (candidates.length > 1 && best.score === candidates[1].score) return null;
    if (best.contextMatches === 0) return null;
    if (anchor.repeats > 1 && best.contextMatches < 2) return null;
    if (offsets.length > 1 && best.contextMatches < 2 && best.score < 4) return null;
    return [best.start, best.end];
}

function lineOffset(text, line) {
    let offset = 0;
    for (let i = 0; i < line; i++) {
        const end = text.indexOf('\n', offset);
        if (end === -1) return text.length;
        offset = end + 1;
    }
    return offset;
}

function domText(root) {
    const doc = root.ownerDocument;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
            return !node.parentElement?.closest('button, .collapse-indicator, script, style, .frontmatter-container')
                ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        },
    });
    const nodes = [];
    let text = '';
    while (walker.nextNode()) {
        const node = walker.currentNode;
        nodes.push({ node, from: text.length, to: text.length + node.length });
        text += node.data;
    }
    return { text, nodes };
}

function unwrap(mark) {
    const parent = mark.parentNode;
    if (!parent) return;
    mark.replaceWith(...mark.childNodes);
    parent.normalize();
}

class ClozeSpacePlugin extends Plugin {
    async onload() {
        const saved = await this.loadData() || {};
        this.settings = {
            style: Object.hasOwn(styles, saved.style) ? saved.style : 'blur',
            blurIntensity: Number.isFinite(saved.blurIntensity) ? Math.min(20, Math.max(1, saved.blurIntensity)) : 8,
        };
        this.items = Array.isArray(saved.items) ? saved.items : [];
        this.legacySettings = saved.legacySettings || (!saved.version ? { ...saved } : {});
        this.revealed = new Set();
        this.reading = new Map();
        this.blurAreas = [];

        this.registerView(VIEW_TYPE, (leaf) => new ClozeListView(leaf, this));
        this.registerEditorExtension(this.editorExtension());
        this.registerMarkdownPostProcessor((element, context) => {
            const info = context.getSectionInfo(element);
            if (!info) return;
            const record = { context, info, marks: [], errors: new Set() };
            const child = new MarkdownRenderChild(element);
            child.onunload = () => {
                record.marks.forEach(unwrap);
                if (this.reading.get(element) === record) this.reading.delete(element);
            };
            context.addChild(child);
            this.reading.set(element, record);
            if (this.items.some((item) => item.path === context.sourcePath)) this.queueReading(element, record);
        });
        this.addSettingTab(new ClozeSpaceSettingTab(this.app, this));
        this.addRibbonIcon('square-dashed-mouse-pointer', '全局填空模式 · 框选遮罩', () => this.toggleClozeMode());
        this.addCommand({ id: 'toggle-cloze-mode', name: '切换全局填空框选模式', callback: () => this.toggleClozeMode() });
        this.addCommand({
            id: 'mask-selection', name: '选中文字生成挖空',
            editorCallback: (editor, view) => this.createFromEditor(editor, view),
        });
        this.addCommand({ id: 'open-list', name: '打开遮罩列表', callback: () => this.openPanel('all') });
        this.addCommand({ id: 'review-due', name: '打开到期复习队列', callback: () => this.openPanel('due') });
        this.addCommand({ id: 'reveal-all', name: '揭示或遮住当前笔记的全部挖空', callback: () => this.toggleAll() });
        this.addCommand({ id: 'cycle-style', name: '切换遮罩样式', callback: () => this.cycleStyle() });
        this.addCommand({ id: 'export-data', name: '导出遮罩与回忆 JSON', callback: () => this.exportData() });
        this.registerEvent(this.app.vault.on('rename', (file, oldPath) => this.renamePath(file, oldPath)));
        this.registerEvent(this.app.vault.on('delete', () => this.renderPanels()));
        this.registerEvent(this.app.vault.on('modify', (file) => {
            if (this.items.some((item) => item.path === file.path)) this.refresh();
        }));
        this.registerEvent(this.app.workspace.on('file-open', () => {
            this.revealed.clear();
            this.refresh();
        }));
        this.registerDomEvent(document, 'keydown', (event) => {
            if (event.altKey && !event.isComposing && event.code === 'KeyR') {
                event.preventDefault();
                this.toggleAll();
            }
        });
    }

    editorExtension() {
        const plugin = this;
        return ViewPlugin.fromClass(class {
            constructor(view) {
                this.doc = view.state.doc;
                this.source = this.doc.toString();
                this.signature = digest(this.source);
                this.decorations = this.build(view);
            }
            update(update) {
                if (update.docChanged) {
                    this.doc = update.state.doc;
                    this.source = this.doc.toString();
                    this.signature = digest(this.source);
                }
                if (update.docChanged || update.viewportChanged || update.transactions.some((tx) => tx.effects.some((eff) => eff.is(refreshEffect)))) {
                    this.decorations = this.build(update.view);
                }
            }
            build(view) {
                const path = view.state.field(editorInfoField, false)?.file?.path;
                if (!path) return Decoration.none;
                const ranges = [];
                for (const item of plugin.items) {
                    if (item.path !== path) continue;
                    const range = resolveAnchor(item.anchor, this.source, this.signature);
                    if (!range) continue;
                    if (!view.visibleRanges.some(({ from, to }) => from < range[1] && to > range[0])) continue;
                    const mark = Decoration.mark({ class: 'cs-mask',
                        attributes: plugin.markAttributes(item) });
                    ranges.push(mark.range(...range));
                }
                return Decoration.set(ranges, true);
            }
        }, {
            decorations: (instance) => instance.decorations,
            eventHandlers: {
                mousedown(event) {
                    if (!event.target.closest('.cs-mask') || event.shiftKey) return false;
                    event.preventDefault();
                    return true;
                },
                click(event) {
                    const mark = event.target.closest('.cs-mask');
                    if (!mark || event.shiftKey) return false;
                    plugin.toggleReveal(mark.dataset.csId);
                    return true;
                },
            },
        });
    }

    serialize(items = this.items, settings = this.settings) {
        return { version: 2, ...settings, items, legacySettings: this.legacySettings };
    }

    async updateData(change) {
        const apply = async () => {
            const copy = JSON.parse(JSON.stringify(this.serialize()));
            if (change(copy) === false) return false;
            try {
                await this.saveData(copy);
            } catch {
                new Notice('填空记录保存失败，请重试');
                return false;
            }
            this.items = copy.items;
            this.settings = { style: copy.style, blurIntensity: copy.blurIntensity };
            this.refresh();
            return true;
        };
        const pending = (this._save || Promise.resolve()).catch(() => {}).then(apply);
        this._save = pending;
        return pending;
    }

    async renamePath(file, oldPath) {
        if (!this.items.some((item) => item.path === oldPath || item.path.startsWith(oldPath + '/'))) return;
        await this.updateData((copy) => {
            for (const item of copy.items) {
                if (item.path === oldPath || item.path.startsWith(oldPath + '/')) item.path = file.path + item.path.slice(oldPath.length);
            }
        });
    }

    createFromEditor(editor, view) {
        if (!view.file) { new Notice('先打开一篇 Markdown 笔记'); return; }
        const ranges = editor.listSelections().map(({ anchor, head }) => {
            const first = editor.posToOffset(anchor);
            const last = editor.posToOffset(head);
            return [Math.min(first, last), Math.max(first, last)];
        });
        return this.addRanges(view.file.path, normalize(editor.getValue()), ranges);
    }

    async addRanges(path, text, ranges) {
        const selected = ranges.filter(([from, to]) => text.slice(from, to).trim() && from !== to);
        if (!selected.length) { new Notice('先选中文字或框住一段文字'); return false; }
        let added = 0;
        const ok = await this.updateData((copy) => {
            const signature = digest(text);
            for (const [from, to] of selected) {
                if (copy.items.some((item) => {
                    if (item.path !== path) return false;
                    const old = resolveAnchor(item.anchor, text, signature);
                    return old && old[0] < to && old[1] > from;
                })) continue;
                copy.items.push({ id: globalThis.crypto.randomUUID(), path, anchor: makeAnchor(text, from, to),
                    createdAt: Date.now(), due: localDate(), history: [] });
                added++;
            }
            return !!added;
        });
        if (ok) new Notice('已保存 ' + added + ' 个挖空');
        else if (!added) new Notice('选区中已有遮罩');
        return ok;
    }

    markAttributes(item) {
        return {
            'data-cs-id': item.id,
            'data-cs-style': this.settings.style,
            'data-cs-revealed': String(this.revealed.has(item.id)),
            style: '--cs-blur: ' + this.settings.blurIntensity + 'px',
            title: this.revealed.has(item.id) ? '点击重新遮住' : '点击揭示答案',
        };
    }

    queueReading(element, record) {
        requestAnimationFrame(async () => {
            if (this._unloaded || !element.isConnected || this.reading.get(element) !== record) return;
            try {
                const file = this.app.vault.getAbstractFileByPath(record.context.sourcePath);
                if (!file || file.extension !== 'md') return;
                const text = normalize(await this.app.vault.cachedRead(file));
                if (element.isConnected && !this._unloaded && this.reading.get(element) === record) this.decorateReading(element, record, text);
            } catch {}
        });
    }

    decorateReading(element, record, source) {
        const info = record.context.getSectionInfo(element);
        if (!info) return;
        record.info = info;
        record.marks.forEach(unwrap);
        record.marks = [];
        const errors = new Set();
        const signature = digest(source);
        for (const item of this.items) {
            if (item.path !== record.context.sourcePath) continue;
            const range = resolveAnchor(item.anchor, source, signature);
            if (!range) continue;
            const sectionStart = lineOffset(source, info.lineStart);
            const sectionEnd = lineOffset(source, info.lineEnd + 1);
            const from = Math.max(sectionStart, range[0]);
            const to = Math.min(sectionEnd, range[1]);
            if (from >= to) continue;
            const quote = source.slice(from, to).trim();
            if (!quote) continue;
            const plain = domText(element);
            const raw = source.slice(sectionStart, sectionEnd);
            const sourceMatches = occurrences(raw, quote);
            const visibleMatches = occurrences(plain.text, quote);
            const expected = sourceMatches.indexOf(from + source.slice(from, to).indexOf(quote) - sectionStart);
            if (expected < 0 || sourceMatches.length !== visibleMatches.length) {
                errors.add(item.id);
                continue;
            }
            const start = visibleMatches[expected];
            const end = start + quote.length;
            for (const { node, from: nodeFrom, to: nodeTo } of plain.nodes) {
                if (nodeTo <= start || nodeFrom >= end) continue;
                const domRange = element.ownerDocument.createRange();
                domRange.setStart(node, Math.max(0, start - nodeFrom));
                domRange.setEnd(node, Math.min(node.length, end - nodeFrom));
                const mark = element.ownerDocument.createElement('span');
                mark.className = 'cs-mask';
                for (const [name, value] of Object.entries(this.markAttributes(item))) mark.setAttribute(name, value);
                mark.setAttribute('role', 'button');
                mark.tabIndex = 0;
                mark.setAttribute('aria-label', mark.title);
                mark.onclick = (event) => {
                    if (event.shiftKey) return;
                    event.preventDefault();
                    event.stopPropagation();
                    this.toggleReveal(item.id);
                };
                mark.onkeydown = (event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return;
                    event.preventDefault();
                    event.stopPropagation();
                    this.toggleReveal(item.id);
                };
                domRange.surroundContents(mark);
                record.marks.push(mark);
            }
        }
        if (errors.size !== record.errors.size || [...errors].some((id) => !record.errors.has(id))) {
            record.errors = errors;
            this.renderPanels();
        }
    }

    refresh() {
        if (this._unloaded) return;
        for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
            const cm = leaf.view.editor?.cm;
            if (cm) cm.dispatch({ effects: refreshEffect.of(null) });
        }
        for (const [element, record] of this.reading) {
            if (!element.isConnected) this.reading.delete(element);
            else if (record.marks.length || this.items.some((item) => item.path === record.context.sourcePath)) this.queueReading(element, record);
        }
        for (const area of this.blurAreas) {
            area.dataset.style = this.settings.style;
            area.style.setProperty('--cs-blur', this.settings.blurIntensity + 'px');
        }
        this.renderPanels();
    }

    renderPanels() {
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
            if (leaf.view instanceof ClozeListView) leaf.view.refresh();
        }
    }

    toggleReveal(id) {
        if (this.revealed.has(id)) this.revealed.delete(id);
        else this.revealed.add(id);
        this.refresh();
    }

    toggleAll() {
        const path = this.app.workspace.getMostRecentLeaf()?.view?.file?.path
            || this.app.workspace.getActiveFile()?.path;
        const items = this.items.filter((item) => item.path === path);
        const hide = items.length > 0 && items.every((item) => this.revealed.has(item.id));
        if (!items.length) { new Notice('当前笔记没有遮罩'); return; }
        for (const item of items) {
            if (hide) this.revealed.delete(item.id);
            else this.revealed.add(item.id);
        }
        this.refresh();
    }

    async cycleStyle() {
        const modes = Object.keys(styles);
        if (await this.updateData((copy) => { copy.style = modes[(modes.indexOf(copy.style) + 1) % modes.length]; })) {
            new Notice('遮罩样式 · ' + styles[this.settings.style]);
        }
    }

    async openPanel(mode) {
        let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
        if (!leaf) {
            leaf = this.app.workspace.getRightLeaf(false);
            if (!leaf) return;
            await leaf.setViewState({ type: VIEW_TYPE, active: true });
        }
        await this.app.workspace.revealLeaf(leaf);
        if (!(leaf.view instanceof ClozeListView)) return;
        leaf.view.mode = mode;
        await leaf.view.refresh();
    }

    async noteText(path) {
        const leaf = this.app.workspace.getLeavesOfType('markdown')
            .find(({ view }) => view.file?.path === path && view.getMode() === 'source');
        if (leaf) return normalize(leaf.view.editor.getValue());
        const file = this.app.vault.getAbstractFileByPath(path);
        return file?.extension === 'md' ? normalize(await this.app.vault.cachedRead(file)) : null;
    }

    async itemStatuses() {
        const cache = new Map();
        const previewErrors = new Set([...this.reading].flatMap(([element, record]) =>
            element.isConnected && element.closest('.markdown-preview-view')?.checkVisibility() ? [...record.errors] : []));
        const status = new Map();
        await Promise.all(this.items.map(async (item) => {
            try {
                if (!cache.has(item.path)) cache.set(item.path, this.noteText(item.path).then((text) => ({
                    text, signature: text == null ? null : digest(text),
                })));
                const entry = await cache.get(item.path);
                const range = entry.text == null ? null : resolveAnchor(item.anchor, entry.text, entry.signature);
                status.set(item.id, range ? { range, previewError: previewErrors.has(item.id) } : { error: entry.text == null ? '笔记找不到' : '原文已变化或无法区分重复片段' });
            } catch {
                status.set(item.id, { error: '无法读取笔记' });
            }
        }));
        return status;
    }

    async openAnchor(item, repair = false) {
        const file = this.app.vault.getAbstractFileByPath(item.path);
        if (!file) { new Notice('笔记找不到，请先恢复原笔记'); return; }
        let leaf = this.app.workspace.getLeavesOfType('markdown').find((entry) => entry.view.file?.path === item.path);
        if (!leaf) leaf = this.app.workspace.getLeaf(false);
        await leaf.openFile(file, { active: true, state: { mode: 'source' } });
        const editor = leaf.view.editor;
        if (!editor) return;
        const text = normalize(editor.getValue());
        const range = resolveAnchor(item.anchor, text, digest(text));
        const position = editor.offsetToPos(range ? range[0] : Math.min(item.anchor.from, text.length));
        editor.setCursor(position);
        editor.scrollIntoView({ from: position, to: position }, true);
        if (repair) new Notice('选中正确原文，再点遮罩列表里的「用当前选区修复」');
    }

    async repairAnchor(item) {
        const leaf = this.app.workspace.getMostRecentLeaf();
        const view = leaf?.view?.file ? leaf.view
            : this.app.workspace.getLeavesOfType('markdown').find((entry) => entry.view.file?.path === item.path)?.view;
        const editor = view?.editor;
        if (!editor?.getSelection().trim() || view.file?.path !== item.path) {
            new Notice('请先在该笔记选中文字');
            return;
        }
        const text = normalize(editor.getValue());
        const from = editor.posToOffset(editor.getCursor('from'));
        const to = editor.posToOffset(editor.getCursor('to'));
        const anchor = makeAnchor(text, from, to);
        if (await this.updateData((copy) => {
            const target = copy.items.find((entry) => entry.id === item.id);
            if (!target) return false;
            target.anchor = anchor;
        })) new Notice('遮罩位置已修复');
    }

    async rate(item, value) {
        const option = recallOptions.find(([id]) => id === value);
        if (!option || !this.revealed.has(item.id) || this._rating) return;
        const state = await this.itemStatuses();
        if (!state.get(item.id)?.range || !this.revealed.has(item.id) || this._rating) return;
        this._rating = true;
        try {
            const next = localDate(option[2]);
            if (await this.updateData((copy) => {
                const target = copy.items.find((entry) => entry.id === item.id);
                if (!target || !this.revealed.has(item.id)) return false;
                target.history ||= [];
                target.history.push({ at: new Date().toISOString(), rating: value });
                target.due = next;
            })) {
                this.revealed.delete(item.id);
                this.refresh();
                new Notice('回忆已记录 · ' + next + ' 再复习');
            }
        } finally { this._rating = false; }
    }

    exportData() {
        const blob = new Blob([JSON.stringify(this.serialize(), null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = '全局填空-' + localDate() + '.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        new Notice('已生成遮罩与回忆 JSON');
    }

    anchorAtPoint(x, y) {
        const doc = this.overlay.ownerDocument;
        const previous = this.overlay.style.pointerEvents;
        this.overlay.style.pointerEvents = 'none';
        const target = doc.elementFromPoint(x, y);
        this.overlay.style.pointerEvents = previous;
        const leaf = this.app.workspace.getLeavesOfType('markdown').find((entry) => entry.view.containerEl.contains(target));
        if (!leaf?.view.file) return null;
        const view = leaf.view;
        if (view.getMode() === 'source') {
            const cm = view.editor?.cm;
            if (!cm || !target?.closest('.cm-content')) return { markdown: true };
            const offset = cm.posAtCoords({ x, y });
            return { markdown: true, path: view.file.path, editor: view.editor, offset };
        }

        const caret = doc.caretRangeFromPoint(x, y);
        for (let node = caret?.startContainer?.parentElement; node; node = node.parentElement) {
            const record = this.reading.get(node);
            const info = record?.context.getSectionInfo(node);
            if (!info) continue;
            const data = domText(node);
            const part = data.nodes.find((entry) => entry.node === caret.startContainer);
            if (part) return { markdown: true, path: view.file.path, record, domOffset: part.from + caret.startOffset, rendered: data.text, info };
        }
        return { markdown: true };
    }

    async anchorRectangle(first, last) {
        if (!first?.path || first.path !== last?.path) {
            new Notice('请在同一段 Markdown 正文内框选，或使用选中文字挖空命令');
            return;
        }
        if (first.editor && first.editor === last.editor && first.offset != null && last.offset != null) {
            const text = normalize(first.editor.getValue());
            await this.addRanges(first.path, text, [[Math.min(first.offset, last.offset), Math.max(first.offset, last.offset)]]);
            return;
        }
        if (first.record && first.record === last.record) {
            const text = await this.noteText(first.path);
            if (text == null) return;
            const from = Math.min(first.domOffset, last.domOffset);
            const to = Math.max(first.domOffset, last.domOffset);
            const quote = first.rendered.slice(from, to);
            const lineStart = lineOffset(text, first.info.lineStart);
            const raw = text.slice(lineStart, lineOffset(text, first.info.lineEnd + 1));
            const matches = occurrences(raw, quote);
            const visualMatches = occurrences(first.rendered, quote);
            const index = visualMatches.indexOf(from);
            if (index !== -1 && matches.length === visualMatches.length && matches.length) {
                await this.addRanges(first.path, text, [[lineStart + matches[index], lineStart + matches[index] + quote.length]]);
                return;
            }
        }
        new Notice('这块阅读内容无法精确定位，请切换到编辑模式选中文字挖空');
    }

    toggleClozeMode() {
        if (this.clozeMode) {
            this.exitClozeMode();
        } else {
            this.enterClozeMode();
        }
    }

    enterClozeMode() {
        this.clozeMode = true;
        this.createOverlay();
        this.createExitButton();
        this.createHint();
        
        this.escapeHandler = (e) => {
            if (e.key === 'Escape') {
                this.exitClozeMode();
            }
        };
        document.addEventListener('keydown', this.escapeHandler);
        this.wheelHandler = (e) => this.handleWheel(e);
        document.addEventListener('wheel', this.wheelHandler, { passive: false, capture: true });
        // 拖到窗口外松手时，overlay 收不到 mouseup —— 用 document 兜底
        this.docMoveHandler = (e) => this.handleMouseMove(e);
        this.docUpHandler = (e) => this.handleMouseUp(e);
        this.winBlurHandler = () => this.cancelSelection();
        document.addEventListener('mousemove', this.docMoveHandler, true);
        document.addEventListener('mouseup', this.docUpHandler, true);
        window.addEventListener('blur', this.winBlurHandler);
        
    }

    createOverlay() {
        this.overlay = document.createElement('div');
        this.overlay.className = 'cloze-overlay';
        this.overlay.addEventListener('mousedown', this.handleMouseDown.bind(this));
        this.overlay.addEventListener('mousemove', this.handleMouseMove.bind(this));
        this.overlay.addEventListener('mouseup', this.handleMouseUp.bind(this));
        document.body.appendChild(this.overlay);
    }

    exitClozeMode() {
        this.clozeMode = false;
        this.isSelecting = false;
        this.blurAreas.forEach(area => area.remove());
        this.blurAreas = [];
        // 兜底：清掉所有漏网的遮罩和选框（修「关了还留着」）
        document.querySelectorAll('.cloze-blur-area, .cloze-selection-box').forEach(el => el.remove());
        if (this.selectionBox) { this.selectionBox.remove(); this.selectionBox = null; }
        this.selectionStart = null;
        if (this.wheelHandler) {
            document.removeEventListener('wheel', this.wheelHandler, { capture: true });
            this.wheelHandler = null;
        }
        if (this.docMoveHandler) { document.removeEventListener('mousemove', this.docMoveHandler, true); this.docMoveHandler = null; }
        if (this.docUpHandler) { document.removeEventListener('mouseup', this.docUpHandler, true); this.docUpHandler = null; }
        if (this.winBlurHandler) { window.removeEventListener('blur', this.winBlurHandler); this.winBlurHandler = null; }
        this.cancelSelection();
        this.endResize();
        if (this.overlay) {
            this.overlay.remove();
            this.overlay = null;
        }
        if (this.exitButton) {
            this.exitButton.remove();
            this.exitButton = null;
        }
        if (this.hintElement) {
            this.hintElement.remove();
            this.hintElement = null;
        }
        if (this.escapeHandler) {
            document.removeEventListener('keydown', this.escapeHandler);
            this.escapeHandler = null;
        }
    }

    cancelSelection() {
        this.isSelecting = false;
        this.selectionStart = null;
        if (this.selectionBox) {
            this.selectionBox.remove();
            this.selectionBox = null;
        }
    }

    handleWheel(e) {
        if (!this.clozeMode || !this.overlay) return;
        e.preventDefault();
        e.stopPropagation();
        this.overlay.style.pointerEvents = 'none';
        const el = document.elementFromPoint(e.clientX, e.clientY);
        this.overlay.style.pointerEvents = 'auto';
        let node = el;
        let moved = false;
        while (node && node !== document.body) {
            const canY = node.scrollHeight > node.clientHeight + 1;
            const canX = node.scrollWidth > node.clientWidth + 1;
            if (canY && e.deltaY) { node.scrollTop += e.deltaY; moved = true; }
            if (canX && e.deltaX) { node.scrollLeft += e.deltaX; moved = true; }
            if (moved) break;
            node = node.parentElement;
        }
        if (!moved) {
            const sc = document.querySelector('.markdown-source-view .cm-scroller, .cm-scroller, .markdown-preview-view');
            if (sc) { sc.scrollTop += e.deltaY; }
        }
    }

    /** 边缘命中检测：返回方向字符串或 '' */
    edgeOf(e, el) {
        const r = el.getBoundingClientRect();
        const T = 8;
        const x = e.clientX, y = e.clientY;
        const nearL = x - r.left <= T, nearR = r.right - x <= T;
        const nearT = y - r.top <= T, nearB = r.bottom - y <= T;
        if (nearL && nearT) return 'nw';
        if (nearR && nearT) return 'ne';
        if (nearL && nearB) return 'sw';
        if (nearR && nearB) return 'se';
        if (nearL) return 'w';
        if (nearR) return 'e';
        if (nearT) return 'n';
        if (nearB) return 's';
        return '';
    }

    updateResizeCursor(e, el) {
        const d = this.edgeOf(e, el);
        const map = { nw:'nwse-resize', se:'nwse-resize', ne:'nesw-resize', sw:'nesw-resize',
                      n:'ns-resize', s:'ns-resize', e:'ew-resize', w:'ew-resize' };
        el.style.cursor = map[d] || 'default';
    }

    beginResize(e, el) {
        const dir = this.edgeOf(e, el);
        if (!dir) return;
        e.preventDefault();
        e.stopPropagation();
        const r = el.getBoundingClientRect();
        this._resize = { el, dir, x: e.clientX, y: e.clientY,
                         left: r.left, top: r.top, w: r.width, h: r.height };
        this._resizeMove = (ev) => this.doResize(ev);
        this._resizeEnd = () => this.endResize();
        document.addEventListener('pointermove', this._resizeMove, true);
        document.addEventListener('pointerup', this._resizeEnd, true);
    }

    doResize(e) {
        const R = this._resize;
        if (!R) return;
        const dx = e.clientX - R.x, dy = e.clientY - R.y;
        let { left, top, w, h } = R;
        if (R.dir.includes('e')) w = Math.max(20, R.w + dx);
        if (R.dir.includes('s')) h = Math.max(20, R.h + dy);
        if (R.dir.includes('w')) { w = Math.max(20, R.w - dx); left = R.left + (R.w - w); }
        if (R.dir.includes('n')) { h = Math.max(20, R.h - dy); top = R.top + (R.h - h); }
        R.el.style.left = left + 'px';
        R.el.style.top = top + 'px';
        R.el.style.width = w + 'px';
        R.el.style.height = h + 'px';
    }

    endResize() {
        this._resize = null;
        if (this._resizeMove) { document.removeEventListener('pointermove', this._resizeMove, true); this._resizeMove = null; }
        if (this._resizeEnd) { document.removeEventListener('pointerup', this._resizeEnd, true); this._resizeEnd = null; }
    }

    createExitButton() {
        this.exitButton = document.createElement('button');
        this.exitButton.className = 'cloze-exit-button';
        this.exitButton.textContent = '退出填空模式';
        this.exitButton.addEventListener('click', () => {
            this.exitClozeMode();
        });
        document.body.appendChild(this.exitButton);
    }

    createHint() {
        this.hintElement = document.createElement('div');
        this.hintElement.className = 'cloze-hint';
        this.hintElement.textContent = '拖动框选。Markdown 内容锚定到原文。Esc 退出框选。';
        document.body.appendChild(this.hintElement);
    }

    handleMouseDown(e) {
        if (e.target.classList.contains('cloze-blur-area')) {
            e.stopPropagation();
            return;
        }
        this.isSelecting = true;
        this.selectionStart = {
            x: e.clientX,
            y: e.clientY,
            target: this.anchorAtPoint(e.clientX, e.clientY)
        };
        this.selectionBox = document.createElement('div');
        this.selectionBox.className = 'cloze-selection-box';
        this.selectionBox.style.position = 'fixed';
        this.selectionBox.style.left = this.selectionStart.x + 'px';
        this.selectionBox.style.top = this.selectionStart.y + 'px';
        this.selectionBox.style.width = '0px';
        this.selectionBox.style.height = '0px';
        this.selectionBox.style.zIndex = '1000';
        document.body.appendChild(this.selectionBox);
        e.preventDefault();
        e.stopPropagation();
    }

    handleMouseMove(e) {
        if (!this.isSelecting || !this.selectionBox) {
            return;
        }
        // 鼠标在窗口外松开时，回来后按钮已经松开 → 直接收尾，避免卡住
        if (e.buttons === 0) {
            this.handleMouseUp(e);
            return;
        }
        const clampX = (v) => Math.max(0, Math.min(v, window.innerWidth));
        const clampY = (v) => Math.max(0, Math.min(v, window.innerHeight));
        const currentX = clampX(e.clientX);
        const currentY = clampY(e.clientY);
        const width = Math.abs(currentX - this.selectionStart.x);
        const height = Math.abs(currentY - this.selectionStart.y);
        const left = Math.min(currentX, this.selectionStart.x);
        const top = Math.min(currentY, this.selectionStart.y);
        this.selectionBox.style.left = left + 'px';
        this.selectionBox.style.top = top + 'px';
        this.selectionBox.style.width = width + 'px';
        this.selectionBox.style.height = height + 'px';
    }

    handleMouseUp(e) {
        if (!this.isSelecting || !this.clozeMode) {
            this.isSelecting = false;
            if (this.selectionBox) { this.selectionBox.remove(); this.selectionBox = null; }
            return;
        }
        this.isSelecting = false;
        if (this.overlay) this.overlay.style.pointerEvents = 'auto';
        if (this.selectionBox) {
            const width = parseFloat(this.selectionBox.style.width) || 0;
            const height = parseFloat(this.selectionBox.style.height) || 0;
            if (width > 10 && height > 10) {
                const boxRect = this.selectionBox.getBoundingClientRect();
                const start = this.selectionStart?.target;
                const end = this.anchorAtPoint(e.clientX, e.clientY);
                if (start?.markdown || end?.markdown) {
                    this.anchorRectangle(start, end);
                } else {
                    this.createBlurArea(boxRect.left, boxRect.top, width, height);
                }
            }
            this.selectionBox.remove();
            this.selectionBox = null;
        }
        this.selectionStart = null;
    }

    createBlurArea(left, top, width, height) {
        const blurArea = document.createElement('div');
        blurArea.className = 'cloze-blur-area';
        blurArea.style.position = 'fixed';
        blurArea.style.left = left + 'px';
        blurArea.style.top = top + 'px';
        blurArea.style.width = width + 'px';
        blurArea.style.height = height + 'px';
        blurArea.style.zIndex = '1001';
        blurArea.style.pointerEvents = 'auto';
        blurArea.addEventListener('pointerdown', (e) => this.beginResize(e, blurArea));
        blurArea.addEventListener('mousemove', (e) => this.updateResizeCursor(e, blurArea));
        blurArea.style.zIndex = '1001';
        blurArea.style.overflow = 'hidden';
        blurArea.dataset.style = this.settings.style;
        blurArea.style.setProperty('--cs-blur', this.settings.blurIntensity + 'px');
        blurArea.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            blurArea.remove();
            const index = this.blurAreas.indexOf(blurArea);
            if (index > -1) {
                this.blurAreas.splice(index, 1);
            }
        });
        blurArea.addEventListener('dblclick', (e) => {
            e.stopPropagation();
            blurArea.remove();
            const index = this.blurAreas.indexOf(blurArea);
            if (index > -1) {
                this.blurAreas.splice(index, 1);
            }
        });
        document.body.appendChild(blurArea);
        this.blurAreas.push(blurArea);
    }
    onunload() {
        this._unloaded = true;
        if (this.clozeMode) this.exitClozeMode();
        for (const record of this.reading.values()) record.marks.forEach(unwrap);
        this.reading.clear();
    }
}

class ClozeListView extends ItemView {
    constructor(leaf, plugin) {
        super(leaf);
        this.plugin = plugin;
        this.mode = 'all';
        this.selected = new Set();
        this.refreshId = 0;
    }

    getViewType() { return VIEW_TYPE; }
    getDisplayText() { return '全局填空'; }
    getIcon() { return 'square-dashed-mouse-pointer'; }
    async onOpen() { await this.refresh(); }

    button(root, text, callback) {
        const button = root.createEl('button', { text });
        button.onclick = callback;
        return button;
    }

    async refresh() {
        const id = ++this.refreshId;
        const p = this.plugin;
        const isInitial = !this.contentEl.firstChild;
        if (isInitial) this.contentEl.createEl('p', { text: '正在定位遮罩…' });
        const status = await p.itemStatuses();
        if (id !== this.refreshId) return;
        const top = this.contentEl.scrollTop;
        this.contentEl.empty();
        const root = this.contentEl.createDiv({ cls: 'cs-panel' });
        const due = p.items.filter((item) => item.due <= localDate() && status.get(item.id)?.range);
        const broken = p.items.filter((item) => !status.get(item.id)?.range);
        const head = root.createDiv({ cls: 'cs-head' });
        head.createEl('h4', { text: '全局填空' });
        this.button(head, '样式 · ' + styles[p.settings.style], () => p.cycleStyle());
        const tabs = root.createDiv({ cls: 'cs-actions' });
        for (const [mode, title] of [['all', '遮罩列表'], ['due', '到期 ' + due.length], ['repair', '待修复 ' + broken.length]]) {
            const button = this.button(tabs, title, () => { this.mode = mode; this.refresh(); });
            button.setAttribute('aria-pressed', String(this.mode === mode));
            if (mode === 'due' && due.length) button.prepend(document.createElement('i'));
        }
        const shown = this.mode === 'due' ? due : this.mode === 'repair' ? broken : p.items;
        if (!shown.length) {
            const empty = root.createDiv({ cls: 'cs-card' });
            empty.createEl('p', { text: this.mode === 'due' ? '今天的到期挖空已清空。' : this.mode === 'repair' ? '没有待修复的遮罩。' : '还没有挖空。先在一篇笔记里选中一段文字。' });
            this.button(empty, this.mode === 'all' ? '进入框选模式 · Esc 退出' : '查看遮罩列表', () => {
                if (this.mode === 'all') p.toggleClozeMode();
                else { this.mode = 'all'; this.refresh(); }
            });
            return;
        }
        if (this.mode !== 'due') {
            const batch = root.createDiv({ cls: 'cs-actions' });
            const checked = shown.filter((item) => this.selected.has(item.id));
            this.button(batch, checked.length === shown.length ? '取消全选' : '全选', () => {
                const deselect = checked.length === shown.length;
                for (const item of shown) {
                    if (deselect) this.selected.delete(item.id);
                    else this.selected.add(item.id);
                }
                this.refresh();
            });
            if (checked.length) {
                this.button(batch, '揭示所选', () => { checked.forEach((item) => p.revealed.add(item.id)); p.refresh(); });
                this.button(batch, '遮住所选', () => { checked.forEach((item) => p.revealed.delete(item.id)); p.refresh(); });
                this.button(batch, '删除所选遮罩', () => this.confirmDelete(checked));
            }
            root.createEl('p', { text: '当前笔记一键揭示 · Alt+R', cls: 'cs-meta' });
        }
        const list = root.createDiv({ cls: 'cs-list' });
        for (const item of shown) this.card(list, item, status.get(item.id));
        this.contentEl.scrollTop = top;
    }

    card(parent, item, status) {
        const p = this.plugin;
        const card = parent.createDiv({ cls: 'cs-card' });
        const title = card.createDiv({ cls: 'cs-head' });
        if (this.mode !== 'due') {
            const check = title.createEl('input', { attr: { type: 'checkbox', 'aria-label': '选择 ' + item.path + ' 的遮罩' } });
            check.checked = this.selected.has(item.id);
            check.onchange = () => {
                if (check.checked) this.selected.add(item.id);
                else this.selected.delete(item.id);
                this.refresh();
            };
        }
        this.button(title, item.path.split('/').at(-1).replace(/\.md$/, ''), () => p.openAnchor(item, !status?.range));
        const heading = (item.anchor.heading || '').replace(/^#+\s*/, '');
        if (heading) card.createEl('div', { cls: 'cs-meta', text: heading });
        if (status?.error) {
            card.createEl('div', { cls: 'cs-warning', text: '待修复 · ' + status.error });
            const target = card.createEl('details');
            target.createEl('summary', { text: '查看原锚点' });
            target.createEl('p', { text: item.anchor.quote });
            this.button(card, '用当前选区修复', () => p.repairAnchor(item));
            return;
        }
        if (status?.previewError) card.createEl('div', { cls: 'cs-warning', text: '阅读视图无法映射这段格式，请用编辑视图查看' });
        if (p.revealed.has(item.id)) {
            card.createEl('p', { cls: 'cs-answer', text: item.anchor.quote });
            const score = card.createDiv({ cls: 'cs-actions' });
            for (const [value, name, days] of recallOptions) this.button(score, name + ' · ' + days + '天', () => p.rate(item, value));
        } else {
            this.button(card, '揭示答案', () => p.toggleReveal(item.id));
        }
        card.createEl('div', { cls: 'cs-meta', text: '下次 ' + item.due + ' · 回忆 ' + (item.history?.length || 0) + ' 次' });
    }

    confirmDelete(items) {
        const modal = new Modal(this.app);
        modal.setTitle('删除选中的遮罩');
        modal.contentEl.createEl('p', { text: '删除 ' + items.length + ' 个遮罩及对应回忆记录。笔记正文在原文件中。' });
        const actions = modal.contentEl.createDiv({ cls: 'cs-actions' });
        this.button(actions, '取消 · Esc', () => modal.close());
        this.button(actions, '确认删除', async () => {
            const ids = new Set(items.map((item) => item.id));
            if (await this.plugin.updateData((copy) => { copy.items = copy.items.filter((item) => !ids.has(item.id)); })) {
                for (const id of ids) { this.selected.delete(id); this.plugin.revealed.delete(id); }
                modal.close();
                new Notice('遮罩已删除');
            }
        });
        modal.open();
    }
}

class ClozeSpaceSettingTab extends PluginSettingTab {
    constructor(app, plugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    display() {
        const { containerEl, plugin } = this;
        containerEl.empty();
        containerEl.addClass('sl-settings-cloze-space');
        containerEl.createEl('p', { text: '桌面专用。Markdown 遮罩保存在插件数据里，框选其他视图使用临时遮罩。' });
        new Setting(containerEl).setName('遮罩样式').setDesc('默认模糊，可在遮罩列表一键切换。')
            .addDropdown((dropdown) => {
                for (const [key, name] of Object.entries(styles)) dropdown.addOption(key, name);
                dropdown.setValue(plugin.settings.style).onChange((value) => plugin.updateData((copy) => { copy.style = value; }));
            });
        new Setting(containerEl).setName('模糊强度').setDesc('默认 8px。')
            .addSlider((slider) => slider.setLimits(1, 20, 1).setValue(plugin.settings.blurIntensity)
                .setDynamicTooltip().onChange((value) => plugin.updateData((copy) => { copy.blurIntensity = value; })));
        new Setting(containerEl).setName('复习间隔').setDesc('没想起 1 天、部分想起 3 天、想起 7 天。揭示或略过不计入统计。');
        new Setting(containerEl).setName('遮罩和回忆记录').addButton((button) => button.setButtonText('导出 JSON')
            .onClick(() => plugin.exportData()));
    }
}

module.exports = ClozeSpacePlugin;
