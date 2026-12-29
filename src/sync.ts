import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { MarkEdit } from 'markedit-api';

import { PreviewBlockIndex } from './previewBlocks';
import {
  editorContentYForLine,
  editorLineAtContentY,
  previewContentYForLine,
  previewLineForContentY,
} from './scrollMapping';
import { previewSelectionToEditorSelection } from './previewSelection';
import { loadSettings, markEditPreviewSyncScrollDisabled, PREVIEW_SETTINGS_NAMESPACE, settingsObject } from './settings';
import type { Settings, SyncTiming } from './settings';
import { readSettings, writeSettings } from './settingsFile';

type SyncSource = 'editor' | 'preview' | 'none';
type IntegrationScrollSource = Exclude<SyncSource, 'none'>;
type IntegrationScrollOptions = {
  animated?: boolean;
};
type Disposable = () => void;
type SourceAnimationOverride = {
  source: IntegrationScrollSource;
  animated: boolean;
};
type IntegrationState = {
  isActive?: boolean;
  beginScroll?: (source: IntegrationScrollSource, options?: IntegrationScrollOptions) => void;
  beginPreviewScroll?: (options?: IntegrationScrollOptions) => void;
  beginEditorScroll?: (options?: IntegrationScrollOptions) => void;
};

declare global {
  interface Window {
    __markeditBidirectionalPreviewSync__?: IntegrationState;
  }
}

const PREVIEW_SELECTOR = '.markdown-body';
const LOCK_RELEASE_MS = 180;
const SCROLL_SETTLE_MS = 220;
const SMOOTH_LOCK_RELEASE_MS = 1200;
const ECHO_GUARD_MS = 1500;
const PREVIEW_END_SPACE_VAR = '--markedit-bidirectional-preview-end-space';
const PREVIEW_END_SPACE_STYLE_ID = 'markedit-bidirectional-preview-end-space-style';

export class BidirectionalPreviewSync {
  private settings: Settings = loadSettings();
  private readonly blockIndex = new PreviewBlockIndex();
  private disposables: Disposable[] = [];
  private scrollDisposables: Disposable[] = [];
  private selectionDisposables: Disposable[] = [];
  private editorFrame: number | undefined;
  private previewFrame: number | undefined;
  private selectionFrame: number | undefined;
  private previewPointerDown = false;
  private attachFrame: number | undefined;
  private attachedPreviewPane: HTMLElement | undefined;
  private waitingForPreviewLogged = false;
  private nativeSyncAlertShown = false;
  private source: SyncSource = 'none';
  private sourceAnimationOverride: SourceAnimationOverride | undefined;
  private bypassScrollSettle = false;
  private releaseTimer: ReturnType<typeof setTimeout> | undefined;
  private releaseScrollEndDispose: Disposable | undefined;
  private expectedScroll: { element: HTMLElement; top: number; time: number } | undefined;
  private paddingTarget: HTMLElement | undefined;
  private previewExtraPadding = 0;
  private paddingFrame: number | undefined;
  private observedPreviewScrollHeight = 0;
  private layoutSignature = '';
  private lastSyncSource: Exclude<SyncSource, 'none'> | undefined;
  private mirroredPreviewSelectionStart: number | undefined;
  private started = false;

  start(): void {
    this.stop();
    this.settings = loadSettings();

    if (!markEditPreviewSyncScrollDisabled()) {
      void this.warnAboutNativeSync();
      return;
    }

    this.observePreviewPane();
    this.attachCurrentPreviewPane();
  }

  stop(): void {
    for (const dispose of this.disposables.splice(0)) {
      dispose();
    }
    this.detachScrollListeners();
    this.detachSelectionListeners();

    if (this.editorFrame !== undefined) {
      cancelAnimationFrame(this.editorFrame);
      this.editorFrame = undefined;
    }
    if (this.previewFrame !== undefined) {
      cancelAnimationFrame(this.previewFrame);
      this.previewFrame = undefined;
    }
    if (this.selectionFrame !== undefined) {
      cancelAnimationFrame(this.selectionFrame);
      this.selectionFrame = undefined;
    }
    if (this.attachFrame !== undefined) {
      cancelAnimationFrame(this.attachFrame);
      this.attachFrame = undefined;
    }
    this.clearSourceLock();
    this.expectedScroll = undefined;
    this.lastSyncSource = undefined;
    if (this.paddingFrame !== undefined) {
      cancelAnimationFrame(this.paddingFrame);
      this.paddingFrame = undefined;
    }
    this.restorePreviewPadding();

    this.blockIndex.detach();
    this.attachedPreviewPane = undefined;
    this.waitingForPreviewLogged = false;
    this.nativeSyncAlertShown = false;
    this.started = false;
    this.publishIntegration(false);
  }

  showSetupStatus(): void {
    const previewPane = this.findPreviewPane();
    const nativeDisabled = markEditPreviewSyncScrollDisabled();

    void MarkEdit.showAlert({
      title: 'Bidirectional Preview Sync',
      message: [
        `Extension status: ${this.started ? 'running' : 'not running'}.`,
        `MarkEdit-preview pane: ${previewPane === undefined ? 'not found' : 'found'}.`,
        `MarkEdit-preview syncScroll: ${nativeDisabled ? 'disabled' : 'enabled or unset'}.`,
        '',
        nativeDisabled
          ? 'Setup is ready. Preview mode changes are detected automatically.'
          : `Set "${PREVIEW_SETTINGS_NAMESPACE}.syncScroll" to false, then quit and reopen MarkEdit.`,
      ].join('\n'),
      buttons: ['OK'],
    });
  }

  reloadSettings(): void {
    this.settings = loadSettings();

    if (!markEditPreviewSyncScrollDisabled()) {
      this.stop();
      void this.warnAboutNativeSync();
      return;
    }

    if (!this.started) {
      this.start();
      return;
    }

    const previewPane = this.attachedPreviewPane;
    if (previewPane === undefined) {
      this.attachCurrentPreviewPane();
      return;
    }

    this.detachScrollListeners();
    this.detachSelectionListeners();
    this.clearSourceLock();
    this.attachScrollListeners(MarkEdit.editorView.scrollDOM, previewPane);
    this.attachSelectionListeners(previewPane);
  }

  syncTiming(): SyncTiming {
    return this.settings.syncTiming;
  }

  mirrorPreviewSelection(): boolean {
    return this.settings.mirrorPreviewSelection;
  }

  private observePreviewPane(): void {
    const target = document.body ?? document.documentElement;
    const observer = new MutationObserver(() => this.scheduleAttachCurrentPreviewPane());
    observer.observe(target, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style'],
    });
    this.disposables.push(() => observer.disconnect());
  }

  private scheduleAttachCurrentPreviewPane(): void {
    if (this.attachFrame !== undefined) {
      return;
    }

    this.attachFrame = requestAnimationFrame(() => {
      this.attachFrame = undefined;
      this.attachCurrentPreviewPane();
    });
  }

  private attachCurrentPreviewPane(): void {
    const previewPane = this.findPreviewPane();
    if (previewPane === undefined) {
      if (this.started) {
        this.detachScrollListeners();
        this.blockIndex.detach();
        this.restorePreviewPadding();
        this.attachedPreviewPane = undefined;
        this.started = false;
        this.publishIntegration(false);
      }
      if (!this.waitingForPreviewLogged) {
        console.warn('[Bidirectional Preview Sync] MarkEdit-preview pane not found; waiting for it to appear.');
        this.waitingForPreviewLogged = true;
      }
      return;
    }

    if (this.attachedPreviewPane === previewPane && this.started) {
      return;
    }

    this.detachScrollListeners();
    this.detachSelectionListeners();
    this.capturePreviewPadding(previewPane);
    this.blockIndex.attach(previewPane);
    this.attachScrollListeners(MarkEdit.editorView.scrollDOM, previewPane);
    this.attachSelectionListeners(previewPane);
    this.attachedPreviewPane = previewPane;
    this.waitingForPreviewLogged = false;
    this.started = true;
    this.publishIntegration(true);
    console.info('[Bidirectional Preview Sync] Attached to MarkEdit-preview pane.');
  }

  private detachScrollListeners(): void {
    for (const dispose of this.scrollDisposables.splice(0)) {
      dispose();
    }

    if (this.editorFrame !== undefined) {
      cancelAnimationFrame(this.editorFrame);
      this.editorFrame = undefined;
    }
    if (this.previewFrame !== undefined) {
      cancelAnimationFrame(this.previewFrame);
      this.previewFrame = undefined;
    }
    if (this.paddingFrame !== undefined) {
      cancelAnimationFrame(this.paddingFrame);
      this.paddingFrame = undefined;
    }
    this.expectedScroll = undefined;
  }

  private detachSelectionListeners(): void {
    for (const dispose of this.selectionDisposables.splice(0)) {
      dispose();
    }

    if (this.selectionFrame !== undefined) {
      cancelAnimationFrame(this.selectionFrame);
      this.selectionFrame = undefined;
    }
    this.previewPointerDown = false;
    this.mirroredPreviewSelectionStart = undefined;
  }

  private attachScrollListeners(editorScroller: HTMLElement, previewPane: HTMLElement): void {
    // In whileScrolling mode, sync synchronously inside the scroll handler.
    // Scroll events fire during the rendering update before paint, so writing
    // the paired pane's scrollTop here lands in the same frame. Deferring with
    // requestAnimationFrame moves the write to the next frame, leaving the
    // paired pane a frame behind — an offset proportional to scroll speed.
    const syncInHandler = this.settings.syncTiming === 'whileScrolling';

    const editorHandler = () => {
      if (this.consumeProgrammaticScroll(editorScroller)) {
        return;
      }
      if (this.source === 'preview') {
        return;
      }
      if (syncInHandler) {
        this.maybeSchedulePaddingRefresh(editorScroller, previewPane);
        if (this.nearScrollEnd(editorScroller)) {
          this.schedulePreviewPadding();
        }
        this.syncEditorToPreview(editorScroller, previewPane);
        return;
      }
      this.scheduleEditorSync(editorScroller, previewPane);
    };

    const previewHandler = () => {
      if (this.consumeProgrammaticScroll(previewPane)) {
        return;
      }
      if (this.source === 'editor') {
        return;
      }
      if (syncInHandler) {
        this.maybeSchedulePaddingRefresh(editorScroller, previewPane);
        if (this.nearScrollEnd(previewPane)) {
          this.schedulePreviewPadding();
        }
        this.syncPreviewToEditor(editorScroller, previewPane);
        return;
      }
      this.schedulePreviewSync(editorScroller, previewPane);
    };

    this.addScrollListener(editorScroller, editorHandler);
    this.addScrollListener(previewPane, previewHandler);

    const schedulePadding = () => this.schedulePreviewPadding();
    window.addEventListener('resize', schedulePadding);
    previewPane.addEventListener('load', schedulePadding, true);
    const layoutObserver = new MutationObserver(schedulePadding);
    layoutObserver.observe(previewPane, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden'],
    });
    layoutObserver.observe(document.body ?? document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
    this.scrollDisposables.push(() => {
      window.removeEventListener('resize', schedulePadding);
      previewPane.removeEventListener('load', schedulePadding, true);
      layoutObserver.disconnect();
    });
    this.schedulePreviewPadding();
  }

  // Ignore scroll events caused by our own programmatic scroll, even when a
  // throttled or delayed delivery lands after the time-based source lock has
  // already expired. Without this, the echoed event can bounce the scroll
  // position back through the opposite sync direction (ping-pong).
  private consumeProgrammaticScroll(element: HTMLElement): boolean {
    const expected = this.expectedScroll;
    if (expected === undefined || expected.element !== element) {
      return false;
    }
    this.expectedScroll = undefined;
    if (performance.now() - expected.time > ECHO_GUARD_MS) {
      return false;
    }
    return Math.abs(element.scrollTop - expected.top) < 1;
  }

  private attachSelectionListeners(previewPane: HTMLElement): void {
    if (!this.settings.mirrorPreviewSelection) {
      return;
    }

    // The mirror only runs once a selection gesture has settled, never during an
    // in-progress drag. Reasoning about a single finished `window.getSelection()`
    // state avoids the transient/intermediate selection states WebKit produces
    // mid-drag (collapses as the caret crosses word/span boundaries, anchor
    // placement that does not yet reflect the gesture's intent).
    // `fromPreviewPointer` records whether the settle came from a mouse gesture that
    // began inside the preview. That distinction matters when the resulting
    // selection is empty: a plain click inside the preview clears the native
    // selection to nothing (no anchor node to test), yet it should still collapse
    // the mirrored editor selection — whereas a document-wide keyup during ordinary
    // editor typing must leave the editor cursor alone.
    const finalizeMirror = (fromPreviewPointer: boolean) =>
      this.schedulePreviewSelectionMirror(previewPane, fromPreviewPointer);
    const pointerDownHandler = () => { this.previewPointerDown = true; };
    // Mouse release is tracked on the document so a drag that starts in the preview
    // but ends outside it (for example dragging past the pane's edge before
    // releasing) still finalizes the mirror.
    const pointerUpHandler = () => {
      if (!this.previewPointerDown) {
        return;
      }
      this.previewPointerDown = false;
      finalizeMirror(true);
    };
    // Keyup is tracked on the document, not previewPane: clicking into rendered,
    // non-editable preview content does not move DOM focus into previewPane, so a
    // keyup listener scoped to previewPane would never see the keyup events that
    // fire while extending a selection with the keyboard (e.g. Shift+Arrow).
    const keyUpHandler = () => finalizeMirror(false);
    previewPane.addEventListener('mousedown', pointerDownHandler);
    document.addEventListener('mouseup', pointerUpHandler);
    document.addEventListener('keyup', keyUpHandler);
    this.selectionDisposables.push(() => {
      previewPane.removeEventListener('mousedown', pointerDownHandler);
      document.removeEventListener('mouseup', pointerUpHandler);
      document.removeEventListener('keyup', keyUpHandler);
    });
  }

  private addScrollListener(element: HTMLElement, handler: () => void): void {
    if (this.settings.syncTiming === 'afterScroll') {
      let settleTimer: ReturnType<typeof setTimeout> | undefined;
      const settledHandler = () => {
        if (settleTimer !== undefined) {
          clearTimeout(settleTimer);
          settleTimer = undefined;
        }

        if (this.bypassScrollSettle && this.source !== 'none') {
          handler();
          return;
        }

        settleTimer = setTimeout(() => {
          settleTimer = undefined;
          handler();
        }, SCROLL_SETTLE_MS);
      };

      element.addEventListener('scroll', settledHandler, { passive: true });
      this.scrollDisposables.push(() => {
        if (settleTimer !== undefined) {
          clearTimeout(settleTimer);
        }
        element.removeEventListener('scroll', settledHandler);
      });
      return;
    }

    element.addEventListener('scroll', handler, { passive: true });
    this.scrollDisposables.push(() => element.removeEventListener('scroll', handler));
  }

  private scheduleEditorSync(editorScroller: HTMLElement, previewPane: HTMLElement): void {
    if (this.editorFrame !== undefined) {
      cancelAnimationFrame(this.editorFrame);
    }

    this.editorFrame = requestAnimationFrame(() => {
      this.editorFrame = undefined;
      if (this.source === 'preview') {
        return;
      }
      this.syncEditorToPreview(editorScroller, previewPane);
    });
  }

  private schedulePreviewSync(editorScroller: HTMLElement, previewPane: HTMLElement): void {
    if (this.previewFrame !== undefined) {
      cancelAnimationFrame(this.previewFrame);
    }

    this.previewFrame = requestAnimationFrame(() => {
      this.previewFrame = undefined;
      if (this.source === 'editor') {
        return;
      }
      this.syncPreviewToEditor(editorScroller, previewPane);
    });
  }

  private schedulePreviewSelectionMirror(previewPane: HTMLElement, fromPreviewPointer: boolean): void {
    if (this.selectionFrame !== undefined) {
      cancelAnimationFrame(this.selectionFrame);
    }

    this.selectionFrame = requestAnimationFrame(() => {
      this.selectionFrame = undefined;
      this.mirrorPreviewSelectionToEditor(previewPane, fromPreviewPointer);
    });
  }

  private mirrorPreviewSelectionToEditor(previewPane: HTMLElement, fromPreviewPointer: boolean): void {
    const selection = window.getSelection();
    if (selection === null) {
      return;
    }

    // Decide whether there is a selection to mirror from the range, not from
    // `selection.isCollapsed`. During a word-granularity drag (double-click then
    // drag) WebKit can report a collapsed anchor/focus — the raw drag endpoints —
    // even though the range it renders as highlighted still spans a whole word.
    // The rendered range is what the user sees selected, so it is the source of
    // truth for both whether a selection exists and what it covers.
    const range = selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
    if (range === null || range.collapsed) {
      // The preview selection is empty. Collapse the mirrored editor selection when
      // the user cleared it by interacting with the preview: either the settle came
      // from a preview pointer gesture (a plain click inside rendered preview
      // content clears the native selection to nothing, leaving no anchor node to
      // test), or a caret/anchor still remains inside the preview. A document-wide
      // keyup during ordinary editor typing has neither, so it leaves the editor
      // cursor alone rather than snapping it back to the last mirrored position.
      const anchorNode = selection.anchorNode;
      const clearedInPreview = fromPreviewPointer
        || (anchorNode !== null && previewPane.contains(anchorNode));
      if (clearedInPreview) {
        this.collapseMirroredPreviewSelection();
      }
      return;
    }

    const mapped = previewSelectionToEditorSelection(
      selection,
      previewPane,
      this.blockIndex.all(),
      MarkEdit.editorView.state.doc,
    );
    if (mapped === undefined) {
      this.mirroredPreviewSelectionStart = undefined;
      return;
    }

    this.mirroredPreviewSelectionStart = mapped.range.from;
    MarkEdit.editorView.dispatch({
      selection: mapped.selection,
      effects: EditorView.scrollIntoView(mapped.range, { y: 'nearest' }),
    });
  }

  private collapseMirroredPreviewSelection(): void {
    if (this.mirroredPreviewSelectionStart === undefined) {
      return;
    }

    const cursor = EditorSelection.cursor(this.mirroredPreviewSelectionStart);
    this.mirroredPreviewSelectionStart = undefined;
    MarkEdit.editorView.dispatch({
      selection: EditorSelection.create([cursor]),
      effects: EditorView.scrollIntoView(cursor, { y: 'nearest' }),
    });
  }

  private syncEditorToPreview(editorScroller: HTMLElement, previewPane: HTMLElement): void {
    const view = MarkEdit.editorView;
    const verticalOffset = this.editorPreviewVerticalOffset(editorScroller, previewPane);
    const referenceOffset = this.editorReferenceOffset(editorScroller);
    const line = editorLineAtContentY(view, editorScroller.scrollTop + referenceOffset);
    const paddingTop = previewPaddingTop(previewPane);
    const position = previewContentYForLine(line, this.blockIndex.scrollBlocks(), paddingTop);
    if (position === undefined) {
      return;
    }

    // Keep both scrollbars at exactly 0 at the document start instead of
    // leaving the preview at (padding - chrome offset) pixels.
    const atTop = editorScroller.scrollTop <= 0 && referenceOffset <= 0;
    const raw = position + paddingTop - verticalOffset - referenceOffset;
    if (!atTop && raw > maxScrollTop(previewPane)) {
      // The editor's height map is measured lazily; near the end the mapped
      // position can exceed the end space computed from earlier estimates.
      // Grow the preview end space in the same frame so the preview can reach
      // this position.
      this.setPreviewExtraPadding(previewPane, this.previewExtraPadding + (raw - maxScrollTop(previewPane)));
    }
    const desired = atTop ? 0 : clamp(raw, 0, maxScrollTop(previewPane));
    if (Math.abs(previewPane.scrollTop - desired) < 1) {
      return;
    }

    this.lastSyncSource = 'editor';
    this.withSource('editor', () => {
      const animated = this.animatedForSyncFrom('editor');
      this.expectedScroll = { element: previewPane, top: desired, time: performance.now() };
      scrollElementTo(previewPane, desired, animated);
      this.releaseSourceAfterScroll(previewPane, animated);
    });
  }

  private syncPreviewToEditor(editorScroller: HTMLElement, previewPane: HTMLElement): void {
    const view = MarkEdit.editorView;
    const verticalOffset = this.editorPreviewVerticalOffset(editorScroller, previewPane);
    const referenceOffset = this.editorReferenceOffset(editorScroller);
    const paddingTop = previewPaddingTop(previewPane);
    const contentY = previewPane.scrollTop + verticalOffset + referenceOffset - paddingTop;
    const line = previewLineForContentY(contentY, this.blockIndex.scrollBlocks(), paddingTop);
    if (line === undefined) {
      return;
    }

    const desired = clamp(editorContentYForLine(view, line) - referenceOffset, 0, maxScrollTop(editorScroller));
    if (Math.abs(editorScroller.scrollTop - desired) < 1) {
      return;
    }

    this.lastSyncSource = 'preview';
    this.withSource('preview', () => {
      const animated = this.animatedForSyncFrom('preview');
      this.expectedScroll = { element: editorScroller, top: desired, time: performance.now() };
      scrollElementTo(editorScroller, desired, animated);
      this.releaseSourceAfterScroll(editorScroller, animated);
    });
  }

  // The editor lets the view scroll past the last line (CodeMirror's
  // scrollPastEnd): at the bottom, the reference point reaches the last lines
  // while the last lines sit well above the viewport bottom. Mirror that room
  // as trailing space inside the preview scroller so both panes can scroll to
  // the same positions and reach their end together; otherwise the preview
  // clamps at its end early while the editor keeps scrolling into its blank
  // area. The space is a ::after pseudo-element (not padding on the pane,
  // which would grow the side-by-side grid track) driven by a CSS variable.
  private schedulePreviewPadding(): void {
    if (this.paddingFrame !== undefined) {
      return;
    }
    this.paddingFrame = requestAnimationFrame(() => {
      this.paddingFrame = undefined;
      this.refreshPreviewPadding();
    });
  }

  private maybeSchedulePaddingRefresh(editorScroller: HTMLElement, previewPane: HTMLElement): void {
    if (this.previewPaddingSignature(editorScroller, previewPane) !== this.layoutSignature) {
      this.schedulePreviewPadding();
    }
  }

  private nearScrollEnd(element: HTMLElement): boolean {
    return element.scrollTop + element.clientHeight >= element.scrollHeight - 2;
  }

  // Editor chrome (for example the cursor-driven heading breadcrumb) and the
  // scrollable ranges can change while scrolling, which changes how much room
  // the preview end space must provide.
  private previewPaddingSignature(editorScroller: HTMLElement, previewPane: HTMLElement): string {
    return [
      Math.round(this.editorPreviewVerticalOffset(editorScroller, previewPane)),
      Math.round(maxScrollTop(editorScroller)),
      Math.round(maxScrollTop(previewPane)),
      Math.round(previewPaddingTop(previewPane)),
    ].join('|');
  }

  private refreshPreviewPadding(): void {
    const previewPane = this.paddingTarget;
    if (!this.started || previewPane === undefined || previewPane !== this.attachedPreviewPane) {
      return;
    }
    const view = MarkEdit.editorView;
    const editorScroller = view?.scrollDOM;
    if (editorScroller === undefined) {
      return;
    }

    if (previewPane.classList.contains('overlay')) {
      this.setPreviewExtraPadding(previewPane, 0);
      this.observedPreviewScrollHeight = previewPane.scrollHeight;
      this.layoutSignature = '';
      return;
    }

    const verticalOffset = this.editorPreviewVerticalOffset(editorScroller, previewPane);
    const referenceOffset = this.editorReferenceOffset(editorScroller);
    const paddingTop = previewPaddingTop(previewPane);
    const line = editorLineAtContentY(view, maxScrollTop(editorScroller) + referenceOffset);
    const position = previewContentYForLine(line, this.blockIndex.scrollBlocks(), paddingTop);
    if (position === undefined) {
      this.setPreviewExtraPadding(previewPane, 0);
      this.observedPreviewScrollHeight = previewPane.scrollHeight;
      this.layoutSignature = '';
      return;
    }

    const desiredEnd = Math.max(0, position + paddingTop - verticalOffset - referenceOffset);
    const currentMax = maxScrollTop(previewPane);
    const extra = Math.max(0, this.previewExtraPadding + (desiredEnd - currentMax));
    const changed = this.setPreviewExtraPadding(previewPane, extra);
    this.observedPreviewScrollHeight = previewPane.scrollHeight;
    this.layoutSignature = this.previewPaddingSignature(editorScroller, previewPane);
    if (changed && this.lastSyncSource === 'editor') {
      this.syncEditorToPreview(editorScroller, previewPane);
    } else if (changed && this.lastSyncSource === 'preview') {
      this.syncPreviewToEditor(editorScroller, previewPane);
    }
  }

  private setPreviewExtraPadding(previewPane: HTMLElement, extra: number): boolean {
    const normalized = extra > 0.5 ? Math.ceil(extra) : 0;
    if (Math.abs(normalized - this.previewExtraPadding) < 1) {
      return false;
    }
    if (normalized === 0) {
      previewPane.style.removeProperty(PREVIEW_END_SPACE_VAR);
    } else {
      this.ensurePreviewEndSpaceStyle();
      previewPane.style.setProperty(PREVIEW_END_SPACE_VAR, `${normalized}px`);
    }
    this.previewExtraPadding = normalized;
    return true;
  }

  private ensurePreviewEndSpaceStyle(): void {
    if (document.getElementById(PREVIEW_END_SPACE_STYLE_ID) !== null) {
      return;
    }
    const style = document.createElement('style');
    style.id = PREVIEW_END_SPACE_STYLE_ID;
    style.textContent =
      `.markdown-body::after {
  content: "";
  display: block;
  height: var(${PREVIEW_END_SPACE_VAR}, 0px);
  pointer-events: none;
}`;
    (document.head ?? document.documentElement).appendChild(style);
  }

  private capturePreviewPadding(previewPane: HTMLElement): void {
    if (this.paddingTarget === previewPane) {
      return;
    }
    this.restorePreviewPadding();
    this.paddingTarget = previewPane;
    this.previewExtraPadding = 0;
    this.observedPreviewScrollHeight = 0;
    this.layoutSignature = '';
  }

  private restorePreviewPadding(): void {
    this.paddingTarget?.style.removeProperty(PREVIEW_END_SPACE_VAR);
    this.paddingTarget = undefined;
    this.previewExtraPadding = 0;
    this.observedPreviewScrollHeight = 0;
    this.layoutSignature = '';
  }

  private editorReferenceOffset(editorScroller: HTMLElement): number {
    return editorScroller.clientHeight * this.settings.referenceRatio;
  }

  // Editor chrome above the scroller (for example the CodeMirror breadcrumb
  // panel supplied by MarkEdit-breadcrumb) pushes the editor's visible content
  // down relative to the preview pane. Account for that offset so the same
  // source line lands at the same screen height in both visible panes. Overlay
  // preview mode has no paired visible pane, so leave its coordinates untouched.
  private editorPreviewVerticalOffset(editorScroller: HTMLElement, previewPane: HTMLElement): number {
    if (previewPane.classList.contains('overlay')) {
      return 0;
    }

    const offset = editorScroller.getBoundingClientRect().top - previewPane.getBoundingClientRect().top;
    return Number.isFinite(offset) ? Math.max(0, offset) : 0;
  }

  private withSource(source: Exclude<SyncSource, 'none'>, action: () => void): void {
    this.source = source;
    action();
  }

  private beginIntegrationScroll(source: IntegrationScrollSource, options: IntegrationScrollOptions = {}): void {
    if (!this.started || !isIntegrationScrollSource(source)) {
      return;
    }

    this.clearSourceLock();
    this.source = source;
    this.bypassScrollSettle = true;
    if (options.animated !== undefined) {
      this.sourceAnimationOverride = {
        source,
        animated: options.animated,
      };
    }

    this.releaseSourceAfterDelay(source, options.animated ?? this.defaultAnimated());
  }

  private releaseSourceAfterDelay(source: IntegrationScrollSource, animated: boolean): void {
    this.releaseTimer = setTimeout(() => {
      if (this.source === source) {
        this.source = 'none';
        this.sourceAnimationOverride = undefined;
        this.bypassScrollSettle = false;
      }
      this.releaseTimer = undefined;
    }, animated ? SMOOTH_LOCK_RELEASE_MS : LOCK_RELEASE_MS);
  }

  private releaseSourceAfterScroll(element: HTMLElement, animated: boolean): void {
    if (this.releaseTimer !== undefined) {
      clearTimeout(this.releaseTimer);
    }
    if (this.releaseScrollEndDispose !== undefined) {
      this.releaseScrollEndDispose();
      this.releaseScrollEndDispose = undefined;
    }

    const release = () => {
      if (this.releaseTimer !== undefined) {
        clearTimeout(this.releaseTimer);
        this.releaseTimer = undefined;
      }
      if (this.releaseScrollEndDispose !== undefined) {
        this.releaseScrollEndDispose();
        this.releaseScrollEndDispose = undefined;
      }
      this.source = 'none';
      this.sourceAnimationOverride = undefined;
      this.bypassScrollSettle = false;
    };

    if (animated && 'onscrollend' in window) {
      element.addEventListener('scrollend', release, { once: true });
      this.releaseScrollEndDispose = () => element.removeEventListener('scrollend', release);
      this.releaseTimer = setTimeout(release, SMOOTH_LOCK_RELEASE_MS);
      return;
    }

    this.releaseTimer = setTimeout(() => {
      this.source = 'none';
      this.sourceAnimationOverride = undefined;
      this.bypassScrollSettle = false;
      this.releaseTimer = undefined;
    }, animated ? SMOOTH_LOCK_RELEASE_MS : LOCK_RELEASE_MS);
  }

  private clearSourceLock(): void {
    if (this.releaseTimer !== undefined) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = undefined;
    }
    if (this.releaseScrollEndDispose !== undefined) {
      this.releaseScrollEndDispose();
      this.releaseScrollEndDispose = undefined;
    }
    this.source = 'none';
    this.sourceAnimationOverride = undefined;
    this.bypassScrollSettle = false;
  }

  private animatedForSyncFrom(source: IntegrationScrollSource): boolean {
    if (this.sourceAnimationOverride?.source === source) {
      return this.sourceAnimationOverride.animated;
    }
    return this.defaultAnimated();
  }

  private defaultAnimated(): boolean {
    return this.settings.syncTiming === 'afterScroll';
  }

  private publishIntegration(isActive: boolean): void {
    window.__markeditBidirectionalPreviewSync__ = {
      ...window.__markeditBidirectionalPreviewSync__,
      isActive,
      beginScroll: (source, options) => this.beginIntegrationScroll(source, options),
      beginPreviewScroll: (options) => this.beginIntegrationScroll('preview', options),
      beginEditorScroll: (options) => this.beginIntegrationScroll('editor', options),
    };
  }

  private findPreviewPane(): HTMLElement | undefined {
    const panes = Array.from(document.querySelectorAll<HTMLElement>(PREVIEW_SELECTOR));
    return panes.find(isDisplayed) ?? panes[0];
  }

  private async warnAboutNativeSync(): Promise<void> {
    const message =
      "To avoid conflicts, Bidirectional Preview Sync needs to disable MarkEdit-preview's one-way scroll sync feature.";

    console.warn(`[Bidirectional Preview Sync] ${message}`);
    if (this.nativeSyncAlertShown) {
      return;
    }
    this.nativeSyncAlertShown = true;
    await this.showNativeSyncAlert(message);
  }

  private async showNativeSyncAlert(message: string): Promise<void> {
    const action = await MarkEdit.showAlert({
      title: 'Disable Built-In Scroll Sync',
      message: `${message}\n\nQuit and reopen MarkEdit after disabling it for the change to take effect.`,
      buttons: ['Disable Scroll Sync', 'Not Now'],
    });

    if (action === 0) {
      await this.disableNativeSync();
    }
  }

  private async disableNativeSync(): Promise<void> {
    const parsed = await readSettings();
    if (parsed === undefined) {
      await MarkEdit.showAlert({
        title: "Couldn't Update settings.json",
        message:
          "Your settings.json couldn't be parsed as JSON, so it was left untouched.\n\n" +
          `Set "${PREVIEW_SETTINGS_NAMESPACE}.syncScroll" to false manually.`,
        buttons: ['OK'],
      });
      return;
    }

    parsed[PREVIEW_SETTINGS_NAMESPACE] = {
      ...settingsObject(parsed[PREVIEW_SETTINGS_NAMESPACE]),
      syncScroll: false,
    };

    if (!await writeSettings(parsed)) {
      await MarkEdit.showAlert({
        title: "Couldn't Update settings.json",
        message:
          'MarkEdit could not write settings.json. Check script permissions, or set ' +
          `"${PREVIEW_SETTINGS_NAMESPACE}.syncScroll" to false manually.`,
        buttons: ['OK'],
      });
      return;
    }

    await MarkEdit.showAlert({
      title: 'Relaunch MarkEdit to Finish Setup',
      message: 'Built-In Scroll Sync is now turned off.\n\nQuit and reopen MarkEdit so Bidirectional Preview Sync can take over scrolling.',
      buttons: ['OK'],
    });
  }
}

function scrollElementTo(element: HTMLElement, top: number, animated: boolean): void {
  element.scrollTo({
    top,
    behavior: animated ? 'smooth' : 'instant',
  });
}

function previewPaddingTop(previewPane: HTMLElement): number {
  const value = parseFloat(getComputedStyle(previewPane).paddingTop);
  return Number.isFinite(value) ? value : 0;
}

function maxScrollTop(element: HTMLElement): number {
  return Math.max(0, element.scrollHeight - element.clientHeight);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function isDisplayed(element: HTMLElement): boolean {
  return getComputedStyle(element).display !== 'none' && element.offsetParent !== null;
}

function isIntegrationScrollSource(source: unknown): source is IntegrationScrollSource {
  return source === 'editor' || source === 'preview';
}
