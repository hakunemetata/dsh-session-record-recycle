window.__ModuleLoader__.load({
  id: "dsh-session-record-recycle",
  factory(require) {
    const React = require("react");
    let createPortal = null;
    try {
      const ReactDOM = require("react-dom");
      if (typeof ReactDOM?.createPortal === "function") createPortal = ReactDOM.createPortal;
    } catch {
      // Hosts or test harnesses without react-dom fall back to inline rendering.
    }
    const h = React.createElement;
    const { useEffect, useRef, useSyncExternalStore } = React;

    const API_BASE = "/dsh-session-record-recycle/api";
    const SESSION_MENU_SLOT = "sidebar.workspaces.session.menu.item";
    const FOOTER_SLOT = "sidebar.footer.action";
    const OVERLAY_SLOT = "shell.overlay";
    const PLUGIN_DETAIL_ACTIONS_SLOT = "plugins.detail.actions";
    const PLUGIN_NAME = "dsh-session-record-recycle";
    const TRASH_PAGE_SIZE = 20;
    const TOAST_UNDO_MS = 1000;
    const TOAST_DEFAULT_MS = 1000;
    const CLEANUP_POLL_MS = 2000;
    const CLEANUP_RETRY_POLL_MS = 15000;

    let store = null;

    function managementLabel(action) {
      return action === "uninstall" ? "卸载" : "禁用";
    }

    function useStore() {
      return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    }

    function messageOf(error) {
      if (error && typeof error.message === "string" && error.message.trim() !== "") {
        return error.message;
      }
      return "操作失败，请稍后重试";
    }

    async function apiRequest(route, body, signal) {
      let response;
      try {
        response = await fetch(API_BASE + route, {
          method: body === undefined ? "GET" : "POST",
          credentials: "same-origin",
          headers: body === undefined ? undefined : { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal,
        });
      } catch {
        throw new Error("无法连接 DSH 后端。请确认应用仍在运行后重试。");
      }
      let payload = null;
      const text = await response.text();
      if (text !== "") {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = null;
        }
      }
      if (!response.ok || !payload || payload.ok !== true) {
        const error = new Error(
          payload && typeof payload.error === "string" ? payload.error : "服务器返回了无法识别的响应",
        );
        error.status = response.status;
        error.code = payload && typeof payload.code === "string" ? payload.code : undefined;
        throw error;
      }
      return payload.result;
    }

    function formatBytes(value) {
      const bytes = typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
      if (bytes < 1024) return `${bytes} B`;
      const units = ["KB", "MB", "GB", "TB"];
      let amount = bytes;
      let unit = -1;
      do {
        amount /= 1024;
        unit += 1;
      } while (amount >= 1024 && unit < units.length - 1);
      return `${amount.toFixed(amount < 10 ? 1 : 0)} ${units[unit]}`;
    }

    function formatTime(value) {
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return String(value ?? "");
      try {
        return new Intl.DateTimeFormat("zh-CN", {
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        }).format(date);
      } catch {
        return date.toLocaleString();
      }
    }

    function shortId(id) {
      const text = String(id ?? "");
      return text.length > 20 ? `${text.slice(0, 12)}…${text.slice(-6)}` : text;
    }

    function paginateTrash(trash, requestedPage) {
      const items = Array.isArray(trash?.trash) ? trash.trash.slice() : [];
      items.sort((a, b) => {
        const aTime = Date.parse(a?.deletedAt);
        const bTime = Date.parse(b?.deletedAt);
        const aValue = Number.isFinite(aTime) ? aTime : 0;
        const bValue = Number.isFinite(bTime) ? bTime : 0;
        if (aValue !== bValue) return bValue - aValue;
        return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
      });
      const pageCount = Math.max(1, Math.ceil(items.length / TRASH_PAGE_SIZE));
      const page = Math.min(Math.max(0, Number.isInteger(requestedPage) ? requestedPage : 0), pageCount - 1);
      const start = page * TRASH_PAGE_SIZE;
      return {
        items,
        page,
        pageCount,
        pageItems: items.slice(start, start + TRASH_PAGE_SIZE),
      };
    }

    function withoutTrashItems(trash, removedIds) {
      if (!trash || !Array.isArray(trash.trash)) return trash;
      const removed = new Set(removedIds ?? []);
      const items = trash.trash.filter((item) => !removed.has(item.id));
      return {
        ...trash,
        trash: items,
        totalItems: items.length,
        totalSessions: items.reduce((sum, item) => sum + (item.sessionCount ?? 0), 0),
        totalBytes: items.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0),
      };
    }

    let requestSequence = 0;
    function nextRequestId() {
      requestSequence += 1;
      return `rq-${Date.now().toString(36)}-${requestSequence}-${Math.random().toString(36).slice(2, 10)}`;
    }

    function retentionSuffix(item, retentionEnabled) {
      if (!retentionEnabled || typeof item?.expiresAt !== "string") return "";
      const expires = Date.parse(item.expiresAt);
      if (!Number.isFinite(expires)) return "";
      const remaining = expires - Date.now();
      if (remaining <= 0) return " · 今日到期";
      return ` · 剩 ${Math.ceil(remaining / 86400000)} 天`;
    }

    function ClockIcon({ size = 14 }) {
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 16 16",
          fill: "none",
          "aria-hidden": "true",
          focusable: "false",
        },
        h("circle", {
          cx: 8,
          cy: 8,
          r: 6,
          stroke: "currentColor",
          strokeWidth: 1.4,
        }),
        h("path", {
          d: "M8 4.6V8l2.2 1.4",
          stroke: "currentColor",
          strokeWidth: 1.4,
          strokeLinecap: "round",
          strokeLinejoin: "round",
        }),
      );
    }

    function pruneTrashSelection(selected, trash) {
      const available = new Set(
        (Array.isArray(trash?.trash) ? trash.trash : [])
          .map((item) => item?.id)
          .filter((id) => typeof id === "string" && id !== ""),
      );
      return Array.from(new Set(Array.isArray(selected) ? selected : []))
        .filter((id) => available.has(id));
    }

    function getCurrentSessionId(ctx) {
      try {
        if (ctx.uiWorkspace?.mainReference?.sessionId) return ctx.uiWorkspace.mainReference.sessionId;
        const selected = ctx.uiWorkspace?.selection?.getSnapshot?.();
        if (selected?.sessionId) return selected.sessionId;
        const list = ctx.sessions?.list?.getSnapshot?.();
        if (list?.current) return list.current;
      } catch (error) {
        console.warn("[dsh-session-record-recycle] could not read the current session", error);
      }
      return null;
    }

    function clearCurrentSession(ctx) {
      try {
        if (typeof ctx.uiWorkspace?.clearMain === "function") ctx.uiWorkspace.clearMain();
        else if (typeof ctx.uiWorkspace?.startSession === "function") ctx.uiWorkspace.startSession();
      } catch (error) {
        console.warn("[dsh-session-record-recycle] could not clear the main panel", error);
      }
      try {
        if (typeof ctx.sessions?.clear === "function") ctx.sessions.clear();
      } catch (error) {
        console.warn("[dsh-session-record-recycle] could not clear the client session selection", error);
      }
    }

    async function refreshLists(ctx) {
      const tasks = [];
      for (const serviceName of ["sessions", "workspaces"]) {
        const fn = ctx?.[serviceName]?.refresh;
        if (typeof fn === "function") {
          tasks.push(Promise.resolve().then(() => fn.call(ctx[serviceName])));
        }
      }
      const settled = await Promise.allSettled(tasks);
      for (const result of settled) {
        if (result.status === "rejected") {
          console.warn("[dsh-session-record-recycle] list refresh failed", result.reason);
        }
      }
    }

    class RecycleStore {
      constructor(ctx) {
        this.ctx = ctx;
        this.listeners = new Set();
        this.snapshot = {
          dialog: null,
          dialogError: null,
          trash: null,
          trashLoading: false,
          trashPage: 0,
          trashSelected: [],
          busy: false,
          toast: null,
          toastBusy: false,
        };
        this.dialogSeq = 0;
        this.toastSeq = 0;
        this.toastTimer = null;
        this.cleanupTimer = null;
        this.pollingCleanup = false;
        this.disposed = false;
        this.subscribe = (listener) => {
          this.listeners.add(listener);
          return () => this.listeners.delete(listener);
        };
        this.getSnapshot = () => this.snapshot;
      }

      setTrashPage(page) {
        if (this.snapshot.busy) return;
        const next = paginateTrash(this.snapshot.trash, page).page;
        if (next === (this.snapshot.trashPage ?? 0)) return;
        this.emit({ trashPage: next });
      }

      emit(patch) {
        this.snapshot = Object.assign({}, this.snapshot, patch);
        this.scheduleCleanupRefresh();
        for (const listener of Array.from(this.listeners)) {
          try {
            listener();
          } catch (error) {
            console.error("[dsh-session-record-recycle] UI subscriber failed", error);
          }
        }
      }

      cancelToastTimer() {
        if (this.toastTimer !== null) {
          clearTimeout(this.toastTimer);
          this.toastTimer = null;
        }
      }

      startToastTimer(toast) {
        this.cancelToastTimer();
        if (this.disposed || !toast || toast.sticky) return;
        const id = toast.id;
        this.toastTimer = setTimeout(() => {
          this.toastTimer = null;
          if (this.snapshot.toast?.id === id) this.emit({ toast: null });
        }, toast.undoId ? TOAST_UNDO_MS : TOAST_DEFAULT_MS);
      }

      pauseToastTimer() {
        this.cancelToastTimer();
      }

      resumeToastTimer() {
        if (this.disposed || this.snapshot.toastBusy) return;
        const toast = this.snapshot.toast;
        if (!toast || toast.sticky) return;
        this.startToastTimer(toast);
      }

      showToast(toast) {
        if (this.disposed) return;
        const id = ++this.toastSeq;
        const next = Object.assign({ id }, toast);
        this.emit({ toast: next });
        this.startToastTimer(next);
      }

      dismissToast() {
        if (this.snapshot.toastBusy) return;
        this.cancelToastTimer();
        this.emit({ toast: null });
      }

      dispose() {
        this.disposed = true;
        this.dialogSeq += 1;
        this.cancelToastTimer();
        this.scheduleCleanupRefresh();
        this.listeners.clear();
      }

      canPollCleanup() {
        const { dialog, trash, busy, trashLoading, toastBusy } = this.snapshot;
        return !this.disposed && dialog?.type === "trash" && !busy && !trashLoading && !toastBusy &&
          ["running", "retry-pending", "needs-attention"].includes(trash?.cleanup?.status);
      }

      scheduleCleanupRefresh() {
        if (!this.canPollCleanup()) {
          if (this.cleanupTimer !== null) clearTimeout(this.cleanupTimer);
          this.cleanupTimer = null;
          return;
        }
        if (this.cleanupTimer !== null || this.pollingCleanup) return;
        const interval = this.snapshot.trash.cleanup.status === "running"
          ? CLEANUP_POLL_MS : CLEANUP_RETRY_POLL_MS;
        this.cleanupTimer = setTimeout(() => {
          this.cleanupTimer = null;
          void this.refreshCleanup();
        }, interval);
      }

      async refreshCleanup() {
        if (!this.canPollCleanup() || this.pollingCleanup) return;
        const seq = this.dialogSeq;
        const previous = this.snapshot.trash;
        this.pollingCleanup = true;
        try {
          const status = await apiRequest("/cleanup-status", undefined, AbortSignal.timeout(12000));
          if (this.canPollCleanup() && seq === this.dialogSeq && previous === this.snapshot.trash) {
            if (previous?.revision !== status.revision) {
              await this.refreshState();
            } else {
              this.emit({
                trash: {
                  ...previous,
                  cleanup: status.cleanup,
                  retention: status.retention ?? previous.retention,
                },
              });
            }
          }
        } catch (error) {
          if (error?.status === 404) {
            try {
              const legacy = await apiRequest("/state", undefined, AbortSignal.timeout(12000));
              if (this.canPollCleanup() && seq === this.dialogSeq && previous === this.snapshot.trash) {
                this.emit({ trash: { ...previous, cleanup: legacy.cleanup } });
                return;
              }
            } catch {
              // Fall through to the unavailable state below.
            }
          }
          if (this.canPollCleanup() && seq === this.dialogSeq && previous === this.snapshot.trash) {
            console.warn("[dsh-session-record-recycle] could not refresh cleanup status", error);
            this.emit({ trash: { ...previous, cleanup: { status: "unavailable" } } });
          }
        } finally {
          this.pollingCleanup = false;
          this.scheduleCleanupRefresh();
        }
      }

      async refreshState() {
        const seq = this.dialogSeq;
        try {
          const trash = await apiRequest("/state");
          if (seq !== this.dialogSeq || this.disposed) return;
          this.emit({ trash, trashSelected: pruneTrashSelection(this.snapshot.trashSelected, trash) });
        } catch (error) {
          console.warn("[dsh-session-record-recycle] could not load recycle state", error);
        }
      }

      async openDelete(sessionId, label) {
        if (this.snapshot.busy) return;
        if (typeof sessionId !== "string" || sessionId === "") return;
        const seq = ++this.dialogSeq;
        const displayLabel = typeof label === "string" && label.trim() !== "" ? label : sessionId;
        this.emit({
          dialog: { type: "delete", sessionId, label: displayLabel, phase: "loading", plan: null },
          dialogError: null,
          busy: false,
        });
        try {
          const plan = await apiRequest("/preview", { sessionId, sessionLabel: displayLabel });
          if (seq !== this.dialogSeq) return;
          this.emit({
            dialog: { type: "delete", sessionId, label: displayLabel, phase: "ready", plan },
          });
        } catch (error) {
          if (seq !== this.dialogSeq) return;
          this.emit({
            dialog: { type: "delete", sessionId, label: displayLabel, phase: "error", plan: null },
            dialogError: messageOf(error),
          });
        }
      }

      retryDelete() {
        const dialog = this.snapshot.dialog;
        if (dialog?.type === "delete") void this.openDelete(dialog.sessionId, dialog.label);
      }

      closeDialog() {
        if (this.snapshot.busy) return;
        this.dialogSeq += 1;
        this.emit({ dialog: null, dialogError: null, busy: false, trashSelected: [] });
      }

      async confirmDelete() {
        const dialog = this.snapshot.dialog;
        if (
          !dialog || dialog.type !== "delete" || dialog.phase !== "ready" ||
          !dialog.plan || !dialog.plan.canDelete || this.snapshot.busy
        ) {
          return;
        }
        const seq = this.dialogSeq;
        const currentId = getCurrentSessionId(this.ctx);
        const wasCurrent = Boolean(currentId) && dialog.plan.sessionIds.includes(currentId);
        this.emit({ busy: true, dialogError: null });
        try {
          const result = await apiRequest("/move", {
            sessionId: dialog.sessionId,
            token: dialog.plan.token,
            sessionLabel: dialog.label,
          });
          if (seq !== this.dialogSeq) return;
          this.emit({ dialog: null, busy: false, dialogError: null, trash: result.state, trashPage: 0 });
          if (wasCurrent) clearCurrentSession(this.ctx);
          await refreshLists(this.ctx);
          const warnings = Array.isArray(result.warnings) ? result.warnings : [];
          if (warnings.length > 0) {
            console.warn("[dsh-session-record-recycle] move warnings", warnings);
          }
          this.showToast({
            kind: "success",
            text: "已移入回收站",
            detail: warnings.length > 0 ? `有 ${warnings.length} 条清理警告，会话已安全留在回收站。` : null,
            warnings,
            sticky: warnings.length > 0,
            undoId: result.itemId ?? null,
            view: true,
          });
        } catch (error) {
          if (seq !== this.dialogSeq) return;
          this.emit({
            busy: false,
            dialogError: messageOf(error),
            dialog: Object.assign({}, dialog, { phase: "error", plan: null }),
          });
        }
      }

      async openTrash() {
        if (this.snapshot.busy) return;
        const seq = ++this.dialogSeq;
        this.cancelToastTimer();
        this.emit({
          dialog: { type: "trash" },
          dialogError: null,
          busy: false,
          trashLoading: true,
          trashPage: 0,
          trashSelected: [],
          toast: null,
          toastBusy: false,
        });
        try {
          const trash = await apiRequest("/state");
          if (seq !== this.dialogSeq) return;
          this.emit({ trash, trashLoading: false });
        } catch (error) {
          if (seq !== this.dialogSeq) return;
          this.emit({ trashLoading: false, dialogError: messageOf(error) });
        }
      }

      backToTrash() {
        if (this.snapshot.busy) return;
        this.dialogSeq += 1;
        this.emit({ dialog: { type: "trash" }, dialogError: null, busy: false });
      }

      async openManagement(action, option = action === "uninstall" ? "restore" : "keep") {
        if (this.disposed || this.snapshot.busy || this.snapshot.toastBusy) return;
        const seq = ++this.dialogSeq;
        this.cancelToastTimer();
        this.emit({
          dialog: { type: "management", action, option },
          trashLoading: true,
          dialogError: null,
          toast: null,
        });
        try {
          const trash = await apiRequest("/state");
          if (seq !== this.dialogSeq) return;
          this.emit({ trash, trashLoading: false });
        } catch (error) {
          if (seq !== this.dialogSeq) return;
          this.emit({ trash: null, trashLoading: false, dialogError: messageOf(error) });
        }
      }

      chooseManagementOption(option) {
        const dialog = this.snapshot.dialog;
        if (dialog?.type !== "management" || this.snapshot.busy) return;
        const safe = dialog.action === "uninstall" ? "restore" : "keep";
        if (option !== safe && option !== "purge") return;
        this.emit({ dialog: { ...dialog, option, confirmation: null }, dialogError: null });
      }

      async confirmManagement() {
        const { dialog, busy, trashLoading, trash } = this.snapshot;
        if (this.disposed || dialog?.type !== "management" || busy || trashLoading || !trash || dialog.needsRefresh) return;
        const { action, option } = dialog;
        const items = trash.trash;
        if (option === "purge" && items.length > 0 && !dialog.confirmation) {
          this.emit({
            dialog: { ...dialog, confirmation: { ids: items.map(({ id }) => id), sessions: trash.totalSessions } },
            dialogError: null,
          });
          return;
        }

        const ids = option === "keep" ? []
          : option === "purge" ? dialog.confirmation?.ids ?? [] : items.map(({ id }) => id);
        const seq = this.dialogSeq;
        let completed = 0;
        this.emit({ busy: true, dialogError: null });
        try {
          for (const id of ids) {
            const result = await apiRequest(option === "purge" ? "/purge" : "/restore", { id });
            if (seq !== this.dialogSeq) return;
            completed += 1;
            this.emit({ trash: result.state });
            if (result.warnings?.length > 0) {
              console.warn("[dsh-session-record-recycle] management preparation warnings", result.warnings);
              throw new Error("处理会话时产生警告。请查看回收站和 DSH 日志后重试。");
            }
          }
          if (option === "restore" && completed > 0) await refreshLists(this.ctx);
          if (seq !== this.dialogSeq) return;
          const result = await apiRequest("/manage", { action, option });
          if (seq !== this.dialogSeq) return;
          this.emit({ busy: false });
          this.closeDialog();
          this.showToast({
            kind: "success",
            text: result.application === "restart-required"
              ? `已保存${managementLabel(action)}设置，重启 DSH 后生效`
              : `已${managementLabel(action)}会话回收站`,
          });
        } catch (error) {
          if (seq !== this.dialogSeq) return;
          const needsRefresh = error?.status === undefined ||
            ["trash-not-empty", "cleanup-not-complete", "purge-outcome-unknown"].includes(error?.code);
          const prefix = completed > 0 ? `已处理 ${completed} 项。 ` : "";
          this.emit({
            busy: false,
            dialog: { ...dialog, confirmation: null, needsRefresh },
            dialogError: prefix + messageOf(error),
          });
        }
      }

      async restoreItem(id) {
        if (this.snapshot.busy) return;
        const seq = this.dialogSeq;
        this.emit({ busy: true, dialogError: null });
        try {
          const result = await apiRequest("/restore", { id });
          if (seq !== this.dialogSeq) return;
          this.emit({
            busy: false,
            trash: result.state,
            dialogError: null,
            trashPage: paginateTrash(result.state, this.snapshot.trashPage ?? 0).page,
            trashSelected: pruneTrashSelection(this.snapshot.trashSelected, result.state),
          });
          await refreshLists(this.ctx);
          const warnings = Array.isArray(result.warnings) ? result.warnings : [];
          if (warnings.length > 0) console.warn("[dsh-session-record-recycle] restore warnings", warnings);
          this.showToast({
            kind: "success",
            text: "会话已恢复",
            detail: warnings.length > 0 ? `有 ${warnings.length} 条恢复警告。` : null,
            warnings,
            sticky: warnings.length > 0,
          });
        } catch (error) {
          if (seq !== this.dialogSeq) return;
          this.emit({ busy: false, dialogError: messageOf(error) });
        }
      }

      toggleTrashItem(id) {
        if (this.snapshot.busy) return;
        if (!(this.snapshot.trash?.trash ?? []).some((item) => item.id === id)) return;
        const selected = new Set(this.snapshot.trashSelected ?? []);
        if (selected.has(id)) selected.delete(id);
        else selected.add(id);
        this.emit({
          trashSelected: (this.snapshot.trash?.trash ?? [])
            .map((item) => item.id)
            .filter((candidate) => selected.has(candidate)),
        });
      }

      toggleTrashPageSelection() {
        if (this.snapshot.busy) return;
        const pagination = paginateTrash(this.snapshot.trash, this.snapshot.trashPage ?? 0);
        const pageIds = pagination.pageItems.map((item) => item.id);
        if (pageIds.length === 0) return;
        const selected = new Set(this.snapshot.trashSelected ?? []);
        const allSelected = pageIds.every((id) => selected.has(id));
        for (const id of pageIds) {
          if (allSelected) selected.delete(id);
          else selected.add(id);
        }
        this.emit({
          trashSelected: (this.snapshot.trash?.trash ?? [])
            .map((item) => item.id)
            .filter((id) => selected.has(id)),
        });
      }

      clearTrashSelection() {
        if (this.snapshot.busy) return;
        if ((this.snapshot.trashSelected ?? []).length === 0) return;
        this.emit({ trashSelected: [] });
      }

      async restoreSelected() {
        if (this.snapshot.busy) return;
        const ids = pruneTrashSelection(this.snapshot.trashSelected, this.snapshot.trash);
        if (ids.length === 0) return;
        const seq = this.dialogSeq;
        this.emit({ busy: true, dialogError: null });
        let completed = 0;
        let completedSessions = 0;
        let failed = 0;
        let lastError = "";
        const failedIds = [];
        const warnings = [];
        const sessionCountById = new Map(
          (this.snapshot.trash?.trash ?? []).map((item) => [
            item.id,
            Number.isFinite(item.sessionCount) ? item.sessionCount : 1,
          ]),
        );
        for (const id of ids) {
          try {
            const result = await apiRequest("/restore", { id });
            if (seq !== this.dialogSeq) return;
            completed += 1;
            completedSessions += sessionCountById.get(id) ?? 1;
            if (Array.isArray(result.warnings)) warnings.push(...result.warnings);
            this.emit({
              trash: result.state,
              trashPage: paginateTrash(result.state, this.snapshot.trashPage ?? 0).page,
              trashSelected: pruneTrashSelection(this.snapshot.trashSelected, result.state),
            });
          } catch (error) {
            failed += 1;
            lastError = messageOf(error);
            failedIds.push(id);
          }
        }
        if (seq !== this.dialogSeq) return;
        if (failed > 0) {
          this.emit({
            busy: false,
            dialogError: completed > 0
              ? `已恢复 ${completedSessions} 个选中的会话，另有 ${failed} 项失败：${lastError}`
              : `恢复失败：${lastError}`,
            trashSelected: failedIds,
          });
        } else {
          this.emit({ busy: false, dialogError: null, trashSelected: [] });
        }
        await refreshLists(this.ctx);
        if (completed > 0) {
          this.showToast({
            kind: "success",
            text: `已恢复选中的 ${completedSessions} 个会话`,
            detail: warnings.length > 0 ? `有 ${warnings.length} 条恢复警告。` : null,
            warnings,
            sticky: warnings.length > 0,
          });
        } else {
          this.showToast({ kind: "error", text: "恢复失败", detail: lastError });
        }
      }

      async undoMove(itemId) {
        if (this.snapshot.toastBusy || typeof itemId !== "string" || itemId === "") return;
        this.cancelToastTimer();
        this.emit({ toastBusy: true });
        try {
          const result = await apiRequest("/restore", { id: itemId });
          this.emit({
            toastBusy: false,
            trash: result.state,
            trashPage: paginateTrash(result.state, this.snapshot.trashPage ?? 0).page,
            trashSelected: pruneTrashSelection(this.snapshot.trashSelected, result.state),
          });
          await refreshLists(this.ctx);
          const warnings = Array.isArray(result.warnings) ? result.warnings : [];
          if (warnings.length > 0) console.warn("[dsh-session-record-recycle] undo warnings", warnings);
          this.showToast({
            kind: "success",
            text: "会话已恢复",
            detail: warnings.length > 0 ? `有 ${warnings.length} 条恢复警告。` : null,
            warnings,
            sticky: warnings.length > 0,
          });
        } catch (error) {
          this.emit({ toastBusy: false });
          this.showToast({ kind: "error", text: "恢复失败", detail: messageOf(error) });
        }
      }

      askPurge(id) {
        if (this.snapshot.busy) return;
        const item = (this.snapshot.trash?.trash ?? []).find((candidate) => candidate.id === id);
        if (!item) return;
        this.dialogSeq += 1;
        this.emit({
          dialog: { type: "purge", scope: "item", item },
          dialogError: null,
          busy: false,
        });
      }

      askPurgeSelected() {
        if (this.snapshot.busy) return;
        const selected = new Set(this.snapshot.trashSelected ?? []);
        const items = (this.snapshot.trash?.trash ?? []).filter((item) => selected.has(item.id));
        if (items.length === 0) return;
        this.dialogSeq += 1;
        this.emit({
          dialog: { type: "purge", scope: "selected", items },
          dialogError: null,
          busy: false,
        });
      }

      askPurgeAll() {
        if (this.snapshot.busy) return;
        const trashed = this.snapshot.trash?.trash ?? [];
        if (trashed.length === 0) return;
        this.dialogSeq += 1;
        this.emit({
          dialog: { type: "purge", scope: "all" },
          dialogError: null,
          busy: false,
        });
      }

      async loadPurgePlan(ids, isAll) {
        if (isAll) {
          return apiRequest("/purge-batch/plan", { action: "start", scope: "all" });
        }
        const started = await apiRequest("/purge-batch/plan", {
          action: "start",
          scope: "selected",
        });
        const unique = [...new Set(ids)];
        for (let index = 0; index < unique.length; index += 500) {
          await apiRequest("/purge-batch/plan", {
            action: "add",
            planId: started.planId,
            ids: unique.slice(index, index + 500),
          });
        }
        return apiRequest("/purge-batch/plan", {
          action: "seal",
          planId: started.planId,
        });
      }

      async confirmPurge() {
        const dialog = this.snapshot.dialog;
        if (!dialog || dialog.type !== "purge" || this.snapshot.busy) return;
        const isAll = dialog.scope === "all";
        const isSelected = dialog.scope === "selected";
        const ids = isAll
          ? (this.snapshot.trash?.trash ?? []).map((item) => item.id)
          : isSelected
            ? (dialog.items ?? []).map((item) => item.id)
            : [dialog.item.id];
        if (ids.length === 0) {
          this.backToTrash();
          return;
        }
        const seq = this.dialogSeq;
        this.emit({ busy: true, dialogError: null });
        try {
          let plan;
          try {
            plan = await this.loadPurgePlan(ids, isAll);
          } catch (error) {
            if (error?.status === 404 || error?.code === "not-found") {
              await this.confirmPurgeLegacy(dialog, ids, seq);
              return;
            }
            throw error;
          }
          const result = await apiRequest("/purge-batch", {
            planId: plan.planId,
            requestId: nextRequestId(),
          });
          if (seq !== this.dialogSeq) return;
          const removedIds = Array.isArray(result.removedIds) ? result.removedIds : ids;
          const previous = this.snapshot.trash;
          const nextTrash = withoutTrashItems(previous, removedIds);
          nextTrash.revision = result.revision;
          nextTrash.cleanup = result.cleanup ?? previous?.cleanup;
          this.emit({
            busy: false,
            dialog: { type: "trash" },
            dialogError: null,
            trash: nextTrash,
            trashPage: paginateTrash(nextTrash, this.snapshot.trashPage ?? 0).page,
            trashSelected: (this.snapshot.trashSelected ?? []).filter((id) => !removedIds.includes(id)),
          });
          await refreshLists(this.ctx);
          const warnings = Array.isArray(result.warnings) ? result.warnings : [];
          if (warnings.length > 0) console.warn("[dsh-session-record-recycle] purge warnings", warnings);
          const removedSessions = Number.isFinite(result.removedSessions)
            ? result.removedSessions
            : ids.reduce((sum, id) => {
                const item = previous?.trash?.find((candidate) => candidate.id === id);
                return sum + (item?.sessionCount ?? 1);
              }, 0);
          const detailParts = [];
          if (warnings.length > 0) detailParts.push(`有 ${warnings.length} 条清理警告。`);
          const cleanup = result.cleanup ?? this.snapshot.trash?.cleanup;
          if (cleanup?.status === "running" || cleanup?.status === "retry-pending" || cleanup?.status === "needs-attention") {
            detailParts.push(cleanupStatusText(cleanup));
          }
          this.showToast({
            kind: "success",
            text: isAll
              ? `已永久删除 ${removedSessions} 个会话`
              : isSelected
                ? `已永久删除选中的 ${removedSessions} 个会话`
                : "已永久删除会话",
            detail: detailParts.length > 0 ? detailParts.join(" ") : null,
            warnings,
            sticky: warnings.length > 0,
          });
        } catch (error) {
          if (seq !== this.dialogSeq) return;
          if (error?.code === "purge-outcome-unknown" || error?.status === undefined) {
            this.emit({
              busy: false,
              dialog: { type: "trash" },
              dialogError: "删除结果待确认，请刷新回收站查看状态。",
            });
          } else {
            this.emit({ busy: false, dialogError: messageOf(error) });
          }
        }
      }

      async confirmPurgeLegacy(dialog, ids, seq) {
        const isAll = dialog.scope === "all";
        const isSelected = dialog.scope === "selected";
        let completed = 0;
        let completedSessions = 0;
        let failed = 0;
        let lastError = "";
        const failedIds = [];
        const warnings = [];
        let uncertain = false;
        const sessionCountById = new Map(
          (this.snapshot.trash?.trash ?? []).map((item) => [
            item.id,
            Number.isFinite(item.sessionCount) ? item.sessionCount : 1,
          ]),
        );
        for (const id of ids) {
          try {
            const result = await apiRequest("/purge", { id });
            if (seq !== this.dialogSeq) return;
            completed += 1;
            completedSessions += sessionCountById.get(id) ?? 1;
            if (Array.isArray(result.warnings)) warnings.push(...result.warnings);
            this.emit({
              trash: result.state,
              trashPage: paginateTrash(result.state, this.snapshot.trashPage ?? 0).page,
              trashSelected: pruneTrashSelection(this.snapshot.trashSelected, result.state),
            });
          } catch (error) {
            if (error?.code === "purge-outcome-unknown" || error?.status === undefined) {
              uncertain = true;
              break;
            }
            failed += 1;
            lastError = messageOf(error);
            failedIds.push(id);
            if (!isAll && !isSelected) {
              this.emit({ busy: false, dialogError: lastError });
              return;
            }
          }
        }
        if (seq !== this.dialogSeq) return;
        if (uncertain) {
          const summary = completed > 0 ? `已确认永久删除 ${completedSessions} 个会话。 ` : "";
          this.emit({
            busy: false,
            dialog: { type: "trash" },
            dialogError: summary + "有一项删除结果待确认，请刷新回收站查看状态。",
          });
          if (completed > 0) await refreshLists(this.ctx);
          return;
        }
        if (failed > 0) {
          this.emit({
            busy: false,
            dialog: { type: "trash" },
            dialogError: isAll
              ? `已永久删除 ${completedSessions} 个会话，另有 ${failed} 项失败：${lastError}`
              : `已永久删除选中的 ${completedSessions} 个会话，另有 ${failed} 项失败：${lastError}`,
            trashSelected: isAll ? [] : failedIds,
          });
          await refreshLists(this.ctx);
          return;
        }
        this.emit({
          busy: false,
          dialog: { type: "trash" },
          dialogError: null,
          trashSelected: isSelected ? [] : this.snapshot.trashSelected,
        });
        await refreshLists(this.ctx);
        const detailParts = [];
        if (warnings.length > 0) detailParts.push(`有 ${warnings.length} 条清理警告。`);
        const cleanup = this.snapshot.trash?.cleanup;
        if (cleanup?.status === "running" || cleanup?.status === "retry-pending" || cleanup?.status === "needs-attention") {
          detailParts.push(cleanupStatusText(cleanup));
        }
        this.showToast({
          kind: "success",
          text: isAll
            ? `已永久删除 ${completedSessions} 个会话`
            : isSelected
              ? `已永久删除选中的 ${completedSessions} 个会话`
              : "已永久删除会话",
          detail: detailParts.length > 0 ? detailParts.join(" ") : null,
          warnings,
          sticky: warnings.length > 0,
        });
      }

      async requestRetentionChange(rawValue) {
        if (this.snapshot.busy) return;
        const retentionDays = rawValue === null || rawValue === "" || rawValue === undefined
          ? null : Number(rawValue);
        const retention = this.snapshot.trash?.retention;
        const current = retention?.retentionDays ?? null;
        const isInvalidSettings = Boolean(retention?.error) ||
          (retention?.state === "paused" && retention?.pauseReason === "invalid-settings");
        if (retentionDays === null) {
          if (isInvalidSettings) {
            this.openRetentionReset();
            return;
          }
          if (current === null) return;
          await this.saveRetention(null, false);
          return;
        }
        const seq = this.dialogSeq;
        this.emit({ busy: true, dialogError: null });
        try {
          const preview = await apiRequest("/settings/preview", { retentionDays });
          if (seq !== this.dialogSeq || this.disposed) return;
          if (preview?.recoveryRequired) {
            const pauseReason = preview.pauseReason ?? retention?.pauseReason ?? null;
            if (pauseReason === "invalid-settings") {
              this.emit({
                busy: false,
                dialog: {
                  type: "retention-reset",
                  warning: preview.warning ?? retention?.warning ?? null,
                  error: retention?.error ?? null,
                },
                dialogError: null,
              });
              return;
            }
            this.emit({
              busy: false,
              dialog: {
                type: "retention-recover",
                retentionDays,
                preview,
                eventId: preview.pauseEventId ?? retention?.pauseEventId ?? null,
                pauseReason,
                warning: preview.warning ?? retention?.warning ?? null,
              },
              dialogError: null,
            });
            return;
          }
          this.emit({
            busy: false,
            dialog: { type: "retention", retentionDays, preview },
            dialogError: null,
          });
        } catch (error) {
          if (seq !== this.dialogSeq || this.disposed) return;
          this.emit({ busy: false, dialogError: messageOf(error) });
          if (error?.code === "retention-paused" || error?.code === "invalid-settings") {
            await this.refreshState();
          }
        }
      }

      openRetentionRecover() {
        if (this.snapshot.busy) return;
        const retention = this.snapshot.trash?.retention;
        if (!retention) return;
        this.dialogSeq += 1;
        this.emit({
          dialog: {
            type: "retention-recover",
            retentionDays: retention.retentionDays ?? null,
            preview: null,
            eventId: retention.pauseEventId ?? null,
            pauseReason: retention.pauseReason ?? null,
            warning: retention.warning ?? null,
          },
          dialogError: null,
          busy: false,
        });
      }

      openRetentionReset() {
        if (this.snapshot.busy) return;
        const retention = this.snapshot.trash?.retention;
        this.dialogSeq += 1;
        this.emit({
          dialog: {
            type: "retention-reset",
            warning: retention?.warning ?? null,
            error: retention?.error ?? null,
          },
          dialogError: null,
          busy: false,
        });
      }

      async confirmRetentionChange() {
        const dialog = this.snapshot.dialog;
        if (!dialog || dialog.type !== "retention" || this.snapshot.busy) return;
        await this.saveRetention(dialog.retentionDays, true);
      }

      async confirmRetentionRecover() {
        const dialog = this.snapshot.dialog;
        if (!dialog || dialog.type !== "retention-recover" || this.snapshot.busy) return;
        const seq = this.dialogSeq;
        const body = { action: "recalibrate", eventId: dialog.eventId };
        if (dialog.retentionDays !== null && dialog.retentionDays !== undefined) {
          body.retentionDays = dialog.retentionDays;
        }
        this.emit({ busy: true, dialogError: null });
        try {
          const result = await apiRequest("/retention/recover", body);
          if (seq !== this.dialogSeq || this.disposed) return;
          const nextTrash = result?.state ?? this.snapshot.trash;
          this.emit({
            busy: false,
            dialog: { type: "trash" },
            dialogError: null,
            trash: nextTrash,
            trashPage: paginateTrash(nextTrash, this.snapshot.trashPage ?? 0).page,
            trashSelected: pruneTrashSelection(this.snapshot.trashSelected, nextTrash),
          });
          this.showToast({
            kind: "success",
            text: "已核对时间并重新计时",
          });
        } catch (error) {
          if (seq !== this.dialogSeq || this.disposed) return;
          const errorMessage = messageOf(error);
          if (error?.code === "stale-retention-event") {
            this.emit({ busy: false, dialog: { type: "trash" }, dialogError: errorMessage });
            await this.refreshState();
            return;
          }
          this.emit({ busy: false, dialogError: errorMessage });
        }
      }

      async confirmRetentionReset() {
        const dialog = this.snapshot.dialog;
        if (!dialog || dialog.type !== "retention-reset" || this.snapshot.busy) return;
        const seq = this.dialogSeq;
        this.emit({ busy: true, dialogError: null });
        try {
          const result = await apiRequest("/retention/recover", { action: "reset-settings" });
          if (seq !== this.dialogSeq || this.disposed) return;
          const nextTrash = result?.state ?? this.snapshot.trash;
          this.emit({
            busy: false,
            dialog: { type: "trash" },
            dialogError: null,
            trash: nextTrash,
            trashPage: paginateTrash(nextTrash, this.snapshot.trashPage ?? 0).page,
            trashSelected: pruneTrashSelection(this.snapshot.trashSelected, nextTrash),
          });
          this.showToast({
            kind: "success",
            text: "已重置为一直保留",
          });
        } catch (error) {
          if (seq !== this.dialogSeq || this.disposed) return;
          const errorMessage = messageOf(error);
          if (error?.code === "stale-retention-event" || error?.code === "settings-valid") {
            this.emit({ busy: false, dialog: { type: "trash" }, dialogError: errorMessage });
            await this.refreshState();
            return;
          }
          this.emit({ busy: false, dialogError: errorMessage });
        }
      }

      async saveRetention(retentionDays, applyToExisting) {
        const seq = this.dialogSeq;
        this.emit({ busy: true, dialogError: null });
        try {
          const result = await apiRequest("/settings", { retentionDays, applyToExisting });
          if (seq !== this.dialogSeq || this.disposed) return;
          const nextTrash = result?.state ?? this.snapshot.trash;
          this.emit({
            busy: false,
            dialog: { type: "trash" },
            dialogError: null,
            trash: nextTrash,
            trashPage: paginateTrash(nextTrash, this.snapshot.trashPage ?? 0).page,
            trashSelected: pruneTrashSelection(this.snapshot.trashSelected, nextTrash),
          });
        } catch (error) {
          if (seq !== this.dialogSeq || this.disposed) return;
          this.emit({
            busy: false,
            dialog: { type: "trash" },
            dialogError: messageOf(error),
          });
          if (error?.code === "retention-paused" || error?.code === "invalid-settings") {
            await this.refreshState();
          }
        }
      }
    }

    function TrashIcon({ size = 16 }) {
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.8,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": "true",
          focusable: "false",
        },
        h("path", { d: "M4 7h16" }),
        h("path", { d: "M9 7V4h6v3" }),
        h("path", { d: "M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12" }),
        h("path", { d: "M10 11v6M14 11v6" }),
      );
    }

    function Spinner() {
      return h("span", { className: "dsr-spinner", "aria-hidden": "true" });
    }

    function SessionMenuItemRow({ sessionId, displayTitle, close }) {
      return h(
        "button",
        {
          type: "button",
          role: "menuitem",
          className: "dsr-menu-item",
          "data-dsr-action": "delete-session",
          onClick: () => {
            close?.();
            void store.openDelete(sessionId, displayTitle);
          },
        },
        h(TrashIcon, { size: 16 }),
        h("span", null, "移入回收站…"),
      );
    }

    function SessionMenuItemWithHook(props) {
      const [, setMenuOpen] = props.useMenuOpenState();
      return h(SessionMenuItemRow, Object.assign({}, props, {
        close: () => setMenuOpen(false),
      }));
    }

    function SessionMenuItem(props) {
      if (typeof props.useMenuOpenState === "function") {
        return h(SessionMenuItemWithHook, props);
      }
      return h(SessionMenuItemRow, props);
    }

    function FooterAction(props) {
      const snapshot = useStore();
      const count = snapshot.trash?.totalItems ?? 0;
      const wide = props.wide === true;
      const label = `会话回收站（${count}）`;
      return h(
        "button",
        {
          type: "button",
          className: wide ? "dsr-footer-btn" : "dsr-footer-btn dsr-footer-btn--rail",
          title: label,
          "aria-label": label,
          "data-dsr-action": "open-trash",
          onClick: () => void store.openTrash(),
          disabled: snapshot.busy,
        },
        h(TrashIcon, { size: 16 }),
        wide ? h("span", { className: "dsr-footer-label" }, "会话回收站") : null,
        wide ? h("span", { className: "dsr-count", "aria-hidden": "true" }, String(count)) : null,
      );
    }

    function DialogFrame({ dialog, snapshot, kicker, title, descriptionId, onEscape, actions, children }) {
      const dialogRef = useRef(null);
      const liveRef = useRef({ busy: false, onEscape });
      liveRef.current.busy = snapshot.busy;
      liveRef.current.onEscape = onEscape;

      useEffect(() => {
        const node = dialogRef.current;
        if (!node) return undefined;
        const previous = document.activeElement;
        node.focus?.({ preventScroll: true });

        function onKeyDown(event) {
          if (event.key === "Escape") {
            if (liveRef.current.busy) return;
            event.preventDefault();
            liveRef.current.onEscape();
            return;
          }
          if (event.key !== "Tab") return;
          const focusable = Array.from(
            node.querySelectorAll(
              'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ),
          ).filter((element) => element.getClientRects().length > 0);
          if (focusable.length === 0) {
            event.preventDefault();
            node.focus?.({ preventScroll: true });
            return;
          }
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          const active = document.activeElement;
          if (event.shiftKey && (active === first || !node.contains(active))) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && (active === last || !node.contains(active))) {
            event.preventDefault();
            first.focus();
          }
        }

        document.addEventListener("keydown", onKeyDown, true);
        return () => {
          document.removeEventListener("keydown", onKeyDown, true);
          if (previous && typeof previous.focus === "function" && previous.isConnected) {
            previous.focus({ preventScroll: true });
          }
        };
      }, []);

      return h(
        "div",
        {
          className: "dsr-overlay",
          onMouseDown: (event) => {
            if (event.target === event.currentTarget && !snapshot.busy) onEscape();
          },
        },
        h(
          "section",
          {
            className: dialog?.type === "trash" ? "dsr-dialog dsr-dialog--trash" : "dsr-dialog",
            role: "dialog",
            "aria-modal": "true",
            "aria-labelledby": "dsr-dialog-title",
            "aria-describedby": descriptionId,
            "aria-busy": snapshot.busy ? "true" : "false",
            tabIndex: -1,
            ref: dialogRef,
            "data-dsr-dialog": dialog.type,
          },
          h(
            "header",
            { className: "dsr-dialog-head" },
            h(
              "div",
              null,
              kicker ? h("p", { className: "dsr-kicker" }, kicker) : null,
              h("h2", { id: "dsr-dialog-title" }, title),
            ),
            h(
              "button",
              {
                type: "button",
                className: "dsr-x",
                "aria-label": "关闭",
                onClick: onEscape,
                disabled: snapshot.busy,
              },
              "×",
            ),
          ),
          children,
          h("footer", { className: "dsr-actions" }, actions),
        ),
      );
    }

    function Alert({ children, tone = "error" }) {
      return h("div", { className: `dsr-alert dsr-alert--${tone}`, role: "alert" }, children);
    }

    function DeleteDialog({ dialog, snapshot }) {
      if (dialog.phase === "loading") {
        return h(
          DialogFrame,
          {
            dialog,
            snapshot,
            kicker: "删除会话",
            title: "检查删除范围",
            descriptionId: "dsr-dialog-description",
            onEscape: () => store.closeDialog(),
            actions: [
              h("button", {
                type: "button",
                className: "dsr-btn",
                key: "cancel",
                onClick: () => store.closeDialog(),
                disabled: snapshot.busy,
              }, "取消"),
            ],
          },
          h(
            "div",
            { className: "dsr-loading", id: "dsr-dialog-description", role: "status" },
            h(Spinner),
            h("span", null, "正在检查会话与 subagent 后代…"),
          ),
        );
      }

      if (dialog.phase === "error") {
        return h(
          DialogFrame,
          {
            dialog,
            snapshot,
            kicker: "删除会话",
            title: "未能检查删除范围",
            descriptionId: "dsr-dialog-description",
            onEscape: () => store.closeDialog(),
            actions: [
              h("button", {
                type: "button",
                className: "dsr-btn",
                key: "cancel",
                onClick: () => store.closeDialog(),
                disabled: snapshot.busy,
              }, "关闭"),
              h("button", {
                type: "button",
                className: "dsr-btn dsr-btn--primary",
                key: "retry",
                onClick: () => store.retryDelete(),
                disabled: snapshot.busy,
              }, "重新检查"),
            ],
          },
          h(
            "div",
            { id: "dsr-dialog-description" },
            h(Alert, null, snapshot.dialogError ?? "无法检查删除范围，请稍后重试。"),
            h("p", { className: "dsr-muted dsr-tiny" }, "没有修改任何会话或文件。"),
          ),
        );
      }

      const plan = dialog.plan;
      const canDelete = Boolean(plan && plan.canDelete);
      const blockers = plan?.blockers ?? [];

      return h(
        DialogFrame,
        {
          dialog,
          snapshot,
          kicker: "删除会话",
          title: canDelete ? "将会话移入回收站" : "无法删除会话",
          descriptionId: "dsr-dialog-description",
          onEscape: () => store.closeDialog(),
          actions: [
            h("button", {
              type: "button",
              className: "dsr-btn",
              key: "cancel",
              onClick: () => store.closeDialog(),
              disabled: snapshot.busy,
            }, "取消"),
            canDelete
              ? h("button", {
                  type: "button",
                  className: "dsr-btn dsr-btn--danger",
                  key: "confirm",
                  "data-dsr-action": "confirm-move",
                  onClick: () => void store.confirmDelete(),
                  disabled: snapshot.busy,
                }, snapshot.busy ? "正在移入…" : "移入回收站")
              : h("button", {
                  type: "button",
                  className: "dsr-btn dsr-btn--primary",
                  key: "recheck",
                  onClick: () => store.retryDelete(),
                  disabled: snapshot.busy,
                }, "重新检查"),
          ],
        },
        h(
          "div",
          { id: "dsr-dialog-description" },
          snapshot.dialogError
            ? h(Alert, null, snapshot.dialogError)
            : null,
          canDelete
            ? h(
                "div",
                null,
                h(
                  "p",
                  { className: "dsr-lead" },
                  "将把此会话移入回收站。之后可从回收站恢复或彻底删除。",
                ),
                h(
                  "div",
                  { className: "dsr-scope" },
                  h("div", { className: "dsr-scope-row" },
                    h("span", { className: "dsr-pill dsr-pill--root" }, "当前会话"),
                    h("span", { className: "dsr-ellipsis", title: plan.rootLabel }, plan.rootLabel),
                  ),
                  h("div", { className: "dsr-idline" }, `ID ${plan.rootId}`),
                  h("div", { className: "dsr-meta" },
                    `约 ${formatBytes(plan.totalBytes)}`,
                  ),
                ),
              )
            : h(
                "div",
                null,
                h("p", { className: "dsr-lead" }, "当前不能删除这组会话，未执行任何修改。"),
                h("ul", { className: "dsr-blockers" },
                  blockers.map((blocker, index) =>
                    h(
                      "li",
                      { key: `${blocker.code}-${blocker.sessionId ?? "none"}-${index}` },
                      blocker.sessionId
                        ? `${blocker.message}（会话 ${shortId(blocker.sessionId)}）`
                        : blocker.message,
                    ),
                  ),
                ),
                h("p", { className: "dsr-muted dsr-tiny" }, "请处理后重新检查。"),
              ),
        ),
      );
    }

    function cleanupStatusText(cleanup) {
      switch (cleanup?.status) {
        case "running": return "正在清理已删除会话的缓存和独占图片…";
        case "retry-pending": return `有 ${cleanup.pendingCount} 项后台清理失败，DSH 会自动重试。`;
        case "needs-attention": return `有 ${cleanup.stalledCount ?? cleanup.pendingCount} 项清理需要检查，请查看 DSH 日志。`;
        case "complete": return "已删除会话的后台清理已完成。";
        case "unavailable": return "暂时无法确认后台清理状态，可刷新状态或查看 DSH 日志。";
        default: return "";
      }
    }

    function ManagementActions({ subject }) {
      const pkg = subject?.kind === "bundle" ? subject.pkg : null;
      if (pkg?.name !== PLUGIN_NAME || pkg.official) return null;
      return h(React.Fragment, null,
        pkg.enabled ? h("button", {
          type: "button",
          className: "dsr-btn dsr-btn--small",
          onClick: () => void store.openManagement("disable"),
        }, "禁用选项") : null,
        pkg.installed ? h("button", {
          type: "button",
          className: "dsr-btn dsr-btn--small",
          onClick: () => void store.openManagement("uninstall"),
        }, "卸载选项") : null,
      );
    }

    function ManagementDialog({ dialog, snapshot }) {
      const actionLabel = managementLabel(dialog.action);
      const uninstall = dialog.action === "uninstall";
      const { confirmation } = dialog;
      const { trash, trashLoading, busy, dialogError } = snapshot;
      const requiresRefresh = dialog.needsRefresh || !trash;
      const safe = uninstall ? "restore" : "keep";
      const option = (id, title, detail) => h("label", { className: "dsr-management-option" },
        h("input", {
          type: "radio", className: "dsr-check-input", name: "dsr-management-option", value: id,
          checked: dialog.option === id, disabled: busy, onChange: () => store.chooseManagementOption(id),
        }),
        h("span", null, title, h("span", { className: "dsr-muted dsr-option-detail" }, detail)),
      );
      const goBack = () => confirmation ? store.chooseManagementOption("purge") : store.closeDialog();
      return h(DialogFrame, {
        dialog, snapshot,
        title: confirmation ? "确认永久删除回收站数据？" : `${actionLabel}会话回收站`,
        descriptionId: "dsr-dialog-description",
        onEscape: goBack,
        actions: [
          h("button", {
            type: "button", className: "dsr-btn", key: "cancel", onClick: goBack, disabled: busy,
          }, confirmation ? "返回" : "取消"),
          h("button", {
            type: "button", key: "continue", disabled: busy || trashLoading,
            className: `dsr-btn ${confirmation ? "dsr-btn--danger" : "dsr-btn--primary"}`,
            onClick: requiresRefresh
              ? () => void store.openManagement(dialog.action, dialog.option)
              : () => void store.confirmManagement(),
          }, busy ? "正在处理…" : requiresRefresh ? "刷新回收站" : confirmation
            ? `永久删除并${actionLabel}` : `继续${actionLabel}`),
        ],
      }, h("div", { id: "dsr-dialog-description" },
        dialogError ? h(Alert, null, dialogError) : null,
        trashLoading ? h("p", { role: "status" }, "正在读取回收站…") : null,
        !trashLoading && trash && (confirmation
          ? h("p", { className: "dsr-danger-line" },
            `将永久删除回收站内 ${confirmation.sessions} 个会话，清理完成后再${actionLabel}。此操作不可恢复。`)
          : h(React.Fragment, null,
            h("p", { className: "dsr-lead" }, `回收站中有 ${trash.totalSessions} 个会话，约 ${formatBytes(trash.totalBytes)}。`),
            h("fieldset", { className: "dsr-management-options" },
              h("legend", null, `选择${actionLabel}前如何处理这些会话`),
              uninstall
                ? option(safe, "恢复回收站数据", "将会话移回 DSH，会话恢复后再卸载插件。")
                : option(safe, "保留回收站数据", "重新启用后，可以继续恢复或彻底删除。"),
              option("purge", "彻底删除回收站数据", "永久删除会话并清理独占图片和缓存。"),
            ),
          )),
      ));
    }

    function TrashDialog({ snapshot }) {
      const selectAllRef = useRef(null);
      const trash = snapshot.trash;
      const cleanupMessage = cleanupStatusText(trash?.cleanup);
      const retention = trash?.retention;
      const retentionState = retention?.state ??
        (retention?.error ? "paused" : retention?.enabled === true ? "active" : "manual");
      const isInvalidSettings = Boolean(retention?.error) ||
        (retentionState === "paused" && retention?.pauseReason === "invalid-settings");
      const isClockPaused = retentionState === "paused" && !isInvalidSettings;
      const retentionEnabled = retentionState === "active" && retention?.enabled === true;
      const retentionDays = retention?.retentionDays ?? null;
      const isolatedCount = Number.isInteger(retention?.isolatedCount) && retention.isolatedCount > 0
        ? retention.isolatedCount
        : 0;
      const retentionOptions = [
        { value: null, label: "一直保留" },
        { value: 7, label: "7 天" },
        { value: 14, label: "14 天" },
        { value: 30, label: "30 天" },
      ];
      const retentionDescription = retentionDays === null
        ? "会话会一直留在回收站，直到你手动彻底删除。"
        : `保留期为 ${retentionDays} 天：新移入的会话从移入时起计时，已有会话从确认时起重新计时；到期后先消失，再在后台永久删除并释放空间。`;
      const cleanupStatus = trash?.cleanup?.status;
      const cleanupTone = cleanupStatus === "running"
        ? " dsr-status-line--active"
        : ["retry-pending", "needs-attention", "unavailable"].includes(cleanupStatus)
          ? " dsr-status-line--warning"
          : "";
      const items = trash?.trash ?? [];
      const pagination = paginateTrash(trash, snapshot.trashPage ?? 0);
      const selectedIds = new Set(Array.isArray(snapshot.trashSelected) ? snapshot.trashSelected : []);
      const pageIds = pagination.pageItems.map((item) => item.id);
      const allPageSelected = pageIds.length > 0 && pageIds.every((id) => selectedIds.has(id));
      const totalItems = trash?.totalItems ?? 0;
      const totalSessions = trash?.totalSessions ?? 0;
      const totalBytes = trash?.totalBytes ?? 0;
      const summary = trash && items.length > 0
        ? h("p", { className: "dsr-lead" },
            `共 ${totalSessions} 个会话，约 ${formatBytes(totalBytes)}。`)
        : null;
      let content;
      if (!trash && snapshot.trashLoading) {
        content = h("div", { className: "dsr-loading", role: "status" },
          h(Spinner), h("span", null, "正在读取回收站…"));
      } else if (!trash) {
        content = h("p", { className: "dsr-muted" }, "回收站暂时无法读取，请稍后重试。");
      } else if (items.length === 0) {
        content = h(
          "div",
          { className: "dsr-empty" },
          h(TrashIcon, { size: 34 }),
          h("p", { className: "dsr-empty-title" }, "回收站是空的"),
          h("p", { className: "dsr-muted" }, "移入回收站的会话会出现在这里，可以恢复或彻底删除。"),
        );
      } else {
        content = h(
          React.Fragment,
          null,
          h(
            "div",
            { className: "dsr-trash-toolbar", role: "group", "aria-label": "回收站多选操作" },
            h("label", { className: "dsr-check" },
              h("input", {
                type: "checkbox",
                className: "dsr-check-input",
                checked: allPageSelected,
                onChange: () => store.toggleTrashPageSelection(),
                disabled: snapshot.busy,
                "aria-label": "全选本页",
                ref: (node) => {
                  selectAllRef.current = node;
                  if (node) node.indeterminate = !allPageSelected && pageIds.some((id) => selectedIds.has(id));
                },
              }),
              h("span", null, "全选本页")),
            h("span", { className: "dsr-selected-count", "aria-live": "polite" },
              `已选 ${selectedIds.size} 项`),
            h(
              "div",
              { className: "dsr-bulk-actions" },
              h("button", {
                type: "button",
                className: "dsr-btn dsr-btn--small",
                "data-dsr-action": "restore-selected",
                onClick: () => void store.restoreSelected(),
                disabled: snapshot.busy || selectedIds.size === 0,
              }, "恢复选中"),
              h("button", {
                type: "button",
                className: "dsr-btn dsr-btn--small dsr-btn--danger",
                "data-dsr-action": "ask-purge-selected",
                onClick: () => store.askPurgeSelected(),
                disabled: snapshot.busy || selectedIds.size === 0,
              }, "彻底删除选中"),
              h("button", {
                type: "button",
                className: "dsr-btn dsr-btn--small",
                "data-dsr-action": "clear-trash-selection",
                onClick: () => {
                  store.clearTrashSelection();
                  selectAllRef.current?.focus?.();
                },
                disabled: snapshot.busy || selectedIds.size === 0,
              }, "取消选择"),
            ),
          ),
          h(
            "div",
            {
              className: "dsr-trash-scroll",
              role: "region",
              "aria-label": "回收站会话列表",
              tabIndex: 0,
            },
            h("ul", { className: "dsr-trash-list" },
              pagination.pageItems.map((item) =>
                h("li", {
                  key: item.id,
                  className: "dsr-trash-item",
                  "data-dsr-item": item.id,
                  "data-selected": selectedIds.has(item.id) ? "true" : "false",
                },
                  h("input", {
                    type: "checkbox",
                    className: "dsr-check-input",
                    "data-dsr-action": "select-trash-item",
                    checked: selectedIds.has(item.id),
                    onChange: () => store.toggleTrashItem(item.id),
                    disabled: snapshot.busy,
                    "aria-label": `选择 ${item.rootLabel}`,
                  }),
                  h("div", { className: "dsr-trash-main" },
                    h("h3", { className: "dsr-trash-title", title: item.rootLabel }, item.rootLabel),
                    h("div", { className: "dsr-trash-meta dsr-muted dsr-tiny" },
                      `约 ${formatBytes(item.sizeBytes)} · ${formatTime(item.deletedAt)} 删除${retentionSuffix(item, retentionEnabled)}`),
                  ),
                  h("div", { className: "dsr-item-actions" },
                    h("button", {
                      type: "button",
                      className: "dsr-btn dsr-btn--small",
                      "data-dsr-action": "restore",
                      onClick: () => void store.restoreItem(item.id),
                      disabled: snapshot.busy,
                      "aria-label": `恢复 ${item.rootLabel}`,
                    }, "恢复"),
                    h("button", {
                      type: "button",
                      className: "dsr-btn dsr-btn--small dsr-btn--danger",
                      "data-dsr-action": "ask-purge",
                      onClick: () => store.askPurge(item.id),
                      disabled: snapshot.busy,
                      "aria-label": `彻底删除 ${item.rootLabel}`,
                    }, "彻底删除"),
                  ),
                ),
              ),
            ),
          ),
          pagination.pageCount > 1
            ? h("nav", { className: "dsr-pager", "aria-label": "回收站分页" },
                h("button", {
                  type: "button",
                  className: "dsr-btn dsr-btn--small",
                  "data-dsr-action": "trash-prev-page",
                  onClick: () => store.setTrashPage(pagination.page - 1),
                  disabled: snapshot.busy || pagination.page === 0,
                }, "上一页"),
                h("span", { className: "dsr-page-info", "aria-live": "polite" },
                  `第 ${pagination.page + 1} / ${pagination.pageCount} 页`),
                h("button", {
                  type: "button",
                  className: "dsr-btn dsr-btn--small",
                  "data-dsr-action": "trash-next-page",
                  onClick: () => store.setTrashPage(pagination.page + 1),
                  disabled: snapshot.busy || pagination.page === pagination.pageCount - 1,
                }, "下一页"),
              )
            : null,
        );
      }

      return h(
        DialogFrame,
        {
          dialog: { type: "trash" },
          snapshot,
          kicker: "回收站",
          title: "会话回收站",
          descriptionId: "dsr-dialog-description",
          onEscape: () => store.closeDialog(),
          actions: [
            snapshot.dialogError || trash?.cleanup?.status === "unavailable"
              ? h("button", {
                  type: "button",
                  className: "dsr-btn",
                  key: "retry",
                  onClick: () => void store.openTrash(),
                  disabled: snapshot.busy,
                }, "刷新状态")
              : null,
            items.length > 0
              ? h("button", {
                  type: "button",
                  className: "dsr-btn dsr-btn--danger-quiet dsr-btn--left",
                  key: "all",
                  onClick: () => store.askPurgeAll(),
                  disabled: snapshot.busy,
                  "data-dsr-action": "ask-purge-all",
                }, "清空回收站")
              : null,
            h("button", {
              type: "button",
              className: "dsr-btn",
              key: "close",
              onClick: () => store.closeDialog(),
              disabled: snapshot.busy,
            }, "关闭"),
          ],
        },
        h(
          "div",
          { id: "dsr-dialog-description" },
          snapshot.dialogError
            ? h(Alert, null, snapshot.dialogError)
            : !trash && !snapshot.trashLoading
              ? h(Alert, null, "无法读取回收站。")
              : null,
          snapshot.trashLoading && trash
            ? h("p", { className: "dsr-muted dsr-tiny", role: "status" }, "正在刷新…")
            : null,
          summary,
          trash
            ? h(
                "section",
                {
                  className: "dsr-retention-card",
                  "aria-labelledby": "dsr-retention-title",
                },
                h(
                  "div",
                  { className: "dsr-retention-head" },
                  h(
                    "span",
                    { className: "dsr-retention-title-wrap" },
                    h("span", { className: "dsr-retention-icon" }, h(ClockIcon)),
                    h("h3", {
                      id: "dsr-retention-title",
                      className: "dsr-retention-title",
                    }, "到期自动清理"),
                  ),
                  h(
                    "div",
                    {
                      className: "dsr-retention-options",
                      role: "radiogroup",
                      "aria-labelledby": "dsr-retention-title",
                    },
                    retentionOptions.map((option) => {
                      const checked = !isInvalidSettings && retentionDays === option.value;
                      return h("button", {
                        key: option.value === null ? "none" : String(option.value),
                        type: "button",
                        role: "radio",
                        "aria-checked": checked,
                        className: `dsr-retention-option${checked ? " is-selected" : ""}`,
                        "data-dsr-action": "retention-option",
                        "data-retention-days": option.value === null ? "null" : String(option.value),
                        disabled: snapshot.busy,
                        onClick: () => void store.requestRetentionChange(option.value),
                      }, option.label);
                    }),
                  ),
                ),
                h("p", { className: "dsr-retention-desc" }, retentionDescription),
              )
            : null,
          isInvalidSettings
            ? h(
                "div",
                {
                  className: "dsr-retention-banner",
                  role: "alert",
                  "data-dsr-retention-state": "invalid-settings",
                },
                h(
                  "span",
                  { className: "dsr-retention-banner-text" },
                  retention?.warning ??
                    (retention?.error
                      ? `保留期设置读取失败：${retention.error}`
                      : "自动清理设置已损坏，已暂停自动清理。"),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "dsr-btn dsr-btn--small",
                    "data-dsr-action": "reset-retention-settings",
                    onClick: () => store.openRetentionReset(),
                    disabled: snapshot.busy,
                  },
                  "重置为一直保留",
                ),
              )
            : isClockPaused
              ? h(
                  "div",
                  {
                    className: "dsr-retention-banner",
                    role: "alert",
                    "data-dsr-retention-state": "paused",
                  },
                  h(
                    "span",
                    { className: "dsr-retention-banner-text" },
                    retention?.warning ?? "检测到系统时间异常，已暂停自动清理。",
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "dsr-btn dsr-btn--small",
                      "data-dsr-action": "recalibrate-retention",
                      onClick: () => store.openRetentionRecover(),
                      disabled: snapshot.busy,
                    },
                    "核对时间并重新计时",
                  ),
                )
              : retention?.warning
                ? h(
                    "p",
                    { className: "dsr-retention-warning", role: "status" },
                    retention.warning,
                  )
                : null,
          isolatedCount > 0
            ? h(
                "p",
                {
                  className: "dsr-status-line dsr-status-line--warning",
                  role: "status",
                  "data-dsr-notice": "retention-isolated",
                },
                `有 ${isolatedCount} 个会话的时间信息异常，已跳过自动清理。`,
              )
            : null,
          cleanupMessage
            ? h("p", {
                className: `dsr-status-line${cleanupTone}`,
                role: "status",
              }, cleanupMessage)
            : null,
          content,
          h(
            "div",
            { className: "dsr-tip" },
            "彻底删除前会再次确认；最终清理只删除 DSH 管理的会话数据与其独占图片副本，不删除工作区文件。",
          ),
        ),
      );
    }

    function RetentionDialog({ dialog, snapshot }) {
      const days = dialog.retentionDays;
      const existingCount = dialog.preview?.existingCount ?? 0;
      const lead = existingCount > 0
        ? `已有 ${existingCount} 个会话将从此刻起重新计时，${days} 天后自动永久删除。`
        : `之后移入的会话将在 ${days} 天后自动永久删除。`;
      const note = existingCount > 0
        ? "之后移入的会话从移入时开始计时；到期后会先从回收站列表消失，再在后台释放磁盘空间。若 DSH 已关闭，将在下次启动后自动处理，无法恢复。"
        : "会话从移入时开始计时；到期后会先从回收站列表消失，再在后台释放磁盘空间。若 DSH 已关闭，将在下次启动后自动处理，无法恢复。";
      return h(
        DialogFrame,
        {
          dialog,
          snapshot,
          kicker: "到期自动清理",
          title: `开启 ${days} 天自动清理？`,
          descriptionId: "dsr-dialog-description",
          onEscape: () => store.backToTrash(),
          actions: [
            h("button", {
              type: "button",
              className: "dsr-btn",
              key: "cancel",
              onClick: () => store.backToTrash(),
              disabled: snapshot.busy,
            }, "取消"),
            h("button", {
              type: "button",
              className: "dsr-btn dsr-btn--primary",
              key: "confirm",
              "data-dsr-action": "confirm-retention",
              onClick: () => void store.confirmRetentionChange(),
              disabled: snapshot.busy,
            }, snapshot.busy ? "正在保存…" : "确认开启"),
          ],
        },
        h(
          "div",
          { id: "dsr-dialog-description" },
          h(
            "div",
            { className: "dsr-retention-confirm-box" },
            h(
              "span",
              { className: "dsr-retention-confirm-icon", "aria-hidden": "true" },
              h(ClockIcon, { size: 18 }),
            ),
            h(
              "div",
              { className: "dsr-retention-confirm-copy" },
              h("p", { className: "dsr-retention-confirm-lead" }, lead),
              h("p", { className: "dsr-muted dsr-note" }, note),
            ),
          ),
        ),
      );
    }

    function RetentionRecoverDialog({ dialog, snapshot }) {
      const days = dialog.retentionDays;
      const lead = Number.isFinite(days)
        ? `确认系统时间无误后，将把回收站内已有会话从此刻起重新计时，${days} 天后自动永久删除；本次不会删除任何会话。`
        : "确认系统时间无误后，将把回收站内已有会话从此刻起重新计时；本次不会删除任何会话。";
      const note = "之后移入的会话从移入时开始计时；到期后会先从回收站列表消失，再在后台释放磁盘空间。若 DSH 已关闭，将在下次启动后自动处理，无法恢复。";
      return h(
        DialogFrame,
        {
          dialog,
          snapshot,
          kicker: "到期自动清理",
          title: "核对时间并重新计时？",
          descriptionId: "dsr-dialog-description",
          onEscape: () => store.backToTrash(),
          actions: [
            h("button", {
              type: "button",
              className: "dsr-btn",
              key: "cancel",
              onClick: () => store.backToTrash(),
              disabled: snapshot.busy,
            }, "取消"),
            h("button", {
              type: "button",
              className: "dsr-btn dsr-btn--primary",
              key: "confirm",
              "data-dsr-action": "confirm-retention-recover",
              onClick: () => void store.confirmRetentionRecover(),
              disabled: snapshot.busy,
            }, snapshot.busy ? "正在处理…" : "确认并重新计时"),
          ],
        },
        h(
          "div",
          { id: "dsr-dialog-description" },
          snapshot.dialogError ? h(Alert, null, snapshot.dialogError) : null,
          dialog.warning
            ? h("p", { className: "dsr-retention-warning", role: "status" }, dialog.warning)
            : null,
          h(
            "div",
            { className: "dsr-retention-confirm-box" },
            h(
              "span",
              { className: "dsr-retention-confirm-icon", "aria-hidden": "true" },
              h(ClockIcon, { size: 18 }),
            ),
            h(
              "div",
              { className: "dsr-retention-confirm-copy" },
              h("p", { className: "dsr-retention-confirm-lead" }, lead),
              h("p", { className: "dsr-muted dsr-note" }, note),
            ),
          ),
        ),
      );
    }

    function RetentionResetDialog({ dialog, snapshot }) {
      return h(
        DialogFrame,
        {
          dialog,
          snapshot,
          kicker: "到期自动清理",
          title: "重置自动清理设置？",
          descriptionId: "dsr-dialog-description",
          onEscape: () => store.backToTrash(),
          actions: [
            h("button", {
              type: "button",
              className: "dsr-btn",
              key: "cancel",
              onClick: () => store.backToTrash(),
              disabled: snapshot.busy,
            }, "取消"),
            h("button", {
              type: "button",
              className: "dsr-btn dsr-btn--primary",
              key: "confirm",
              "data-dsr-action": "confirm-retention-reset",
              onClick: () => void store.confirmRetentionReset(),
              disabled: snapshot.busy,
            }, snapshot.busy ? "正在重置…" : "确认重置"),
          ],
        },
        h(
          "div",
          { id: "dsr-dialog-description" },
          snapshot.dialogError ? h(Alert, null, snapshot.dialogError) : null,
          dialog.warning
            ? h("p", { className: "dsr-retention-warning", role: "status" }, dialog.warning)
            : null,
          h(
            "div",
            { className: "dsr-retention-confirm-box" },
            h(
              "span",
              { className: "dsr-retention-confirm-icon", "aria-hidden": "true" },
              h(ClockIcon, { size: 18 }),
            ),
            h(
              "div",
              { className: "dsr-retention-confirm-copy" },
              h(
                "p",
                { className: "dsr-retention-confirm-lead" },
                "将先备份损坏的设置文件，再重置为“一直保留”并清除已有会话的自动清理期限；本次不会删除任何会话。",
              ),
              h(
                "p",
                { className: "dsr-muted dsr-note" },
                "重置后如需自动清理，可重新选择 7、14 或 30 天。",
              ),
            ),
          ),
        ),
      );
    }

    function PurgeDialog({ dialog, snapshot }) {
      const isAll = dialog.scope === "all";
      const isSelected = dialog.scope === "selected";
      const items = isAll
        ? (snapshot.trash?.trash ?? [])
        : isSelected
          ? (dialog.items ?? [])
          : [dialog.item];
      const totalSessions = items.reduce((sum, item) => sum + (item.sessionCount ?? 0), 0);
      const title = isAll
        ? "确认永久删除回收站内的全部会话？"
        : isSelected
          ? "确认永久删除选中的会话？"
          : "确认永久删除会话？";
      const content = isAll || isSelected
        ? [
            h(
              "p",
              { className: "dsr-lead" },
              isAll
                ? `将永久删除回收站内 ${totalSessions} 个会话。`
                : `将永久删除选中的 ${totalSessions} 个会话。`,
            ),
            h("p", { className: "dsr-danger-line" }, "此操作不可恢复，删除后将无法再恢复这些会话。"),
            h("p", { className: "dsr-muted" },
              "将清理这些会话的日志、投影缓存和 workspace 记账。仅当图片副本不再被任何其他会话或缓存引用时，才会删除该独占的 DSH 图片副本。",
            ),
            h(
              "div",
              { className: "dsr-not-touch" },
              "始终不会删除：工作区文件、用户原图、普通文件附件、其他会话共享的图片。",
            ),
          ]
        : [
            h(
              "p",
              { className: "dsr-lead" },
              `将永久删除“${dialog.item.rootLabel}”会话。`,
            ),
            h("p", { className: "dsr-danger-line" }, "此操作不可恢复，删除后将无法再恢复。"),
          ];
      return h(
        DialogFrame,
        {
          dialog,
          snapshot,
          kicker: isAll || isSelected ? "不可恢复" : undefined,
          title,
          descriptionId: "dsr-dialog-description",
          onEscape: () => store.backToTrash(),
          actions: [
            h("button", {
              type: "button",
              className: "dsr-btn",
              key: "cancel",
              onClick: () => store.backToTrash(),
              disabled: snapshot.busy,
            }, "取消"),
            h("button", {
              type: "button",
              className: "dsr-btn dsr-btn--danger",
              key: "confirm",
              "data-dsr-action": "confirm-purge",
              onClick: () => void store.confirmPurge(),
              disabled: snapshot.busy,
            }, snapshot.busy ? "正在永久删除…" : "确认永久删除"),
          ],
        },
        h(
          "div",
          { id: "dsr-dialog-description" },
          snapshot.dialogError ? h(Alert, null, snapshot.dialogError) : null,
          content,
        ),
      );
    }

    function Toast({ toast, busy }) {
      const tone = toast.kind === "error" ? "error" : "success";
      return h(
        "div",
        {
          className: `dsr-toast dsr-toast--${tone}`,
          role: toast.kind === "error" ? "alert" : "status",
          "aria-live": toast.kind === "error" ? "assertive" : "polite",
          onMouseEnter: () => store.pauseToastTimer(),
          onMouseLeave: () => store.resumeToastTimer(),
          onFocus: () => store.pauseToastTimer(),
          onBlur: (event) => {
            if (!event?.currentTarget?.contains?.(event.relatedTarget)) {
              store.resumeToastTimer();
            }
          },
        },
        h(
          "div",
          { className: "dsr-toast-text" },
          h("strong", null, toast.text),
          toast.detail ? h("span", null, toast.detail) : null,
          Array.isArray(toast.warnings) && toast.warnings.length > 0
            ? h(
                "details",
                { className: "dsr-toast-warnings", open: true },
                h("summary", null, `查看 ${toast.warnings.length} 条警告`),
                h(
                  "ul",
                  null,
                  toast.warnings.map((warning, index) =>
                    h("li", { key: index }, String(warning)),
                  ),
                ),
              )
            : null,
        ),
        h(
          "div",
          { className: "dsr-toast-actions" },
          toast.undoId
            ? h("button", {
                type: "button",
                className: "dsr-btn dsr-btn--small",
                onClick: () => void store.undoMove(toast.undoId),
                disabled: busy,
              }, busy ? "正在恢复…" : "撤销")
            : null,
          toast.view
            ? h("button", {
                type: "button",
                className: "dsr-btn dsr-btn--small",
                onClick: () => void store.openTrash(),
                disabled: busy,
              }, "查看")
            : null,
          h("button", {
            type: "button",
            className: "dsr-x dsr-x--toast",
            "aria-label": "关闭提示",
            onClick: () => store.dismissToast(),
            disabled: busy,
          }, "×"),
        ),
      );
    }

    function OverlayRoot() {
      const snapshot = useStore();
      const dialog = snapshot.dialog;
      let dialogView = null;
      if (dialog?.type === "delete") {
        dialogView = h(DeleteDialog, { dialog, snapshot });
      } else if (dialog?.type === "trash") {
        dialogView = h(TrashDialog, { snapshot });
      } else if (dialog?.type === "purge") {
        dialogView = h(PurgeDialog, { dialog, snapshot });
      } else if (dialog?.type === "retention") {
        dialogView = h(RetentionDialog, { dialog, snapshot });
      } else if (dialog?.type === "retention-recover") {
        dialogView = h(RetentionRecoverDialog, { dialog, snapshot });
      } else if (dialog?.type === "retention-reset") {
        dialogView = h(RetentionResetDialog, { dialog, snapshot });
      } else if (dialog?.type === "management") {
        dialogView = h(ManagementDialog, { dialog, snapshot });
      }
      const toastView = snapshot.toast ? h(Toast, { toast: snapshot.toast, busy: snapshot.toastBusy }) : null;
      const styleEl = h("style", { "data-dsr-style": "true", dangerouslySetInnerHTML: { __html: STYLE_TEXT } });
      const portalTarget = typeof document !== "undefined" ? document.body : null;
      if (createPortal && portalTarget) {
        return h(
          React.Fragment,
          null,
          styleEl,
          dialogView ? createPortal(dialogView, portalTarget) : null,
          toastView ? createPortal(toastView, portalTarget) : null,
        );
      }
      return h(React.Fragment, null, styleEl, dialogView, toastView);
    }

    const STYLE_TEXT = `
.dsr-overlay {
  position: fixed; inset: 0; z-index: 1200;
  display: flex; align-items: center; justify-content: center;
  box-sizing: border-box; padding: 24px;
  -webkit-app-region: no-drag;
  background: var(--dsw-alias-bg-mask-1, rgba(15, 23, 42, .45));
  font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Helvetica, Arial, sans-serif);
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}
.dsr-dialog {
  box-sizing: border-box; width: min(540px, calc(100vw - 32px)); max-height: min(86vh, 860px);
  overflow: auto; padding: 24px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10));
  border-radius: 16px; background: var(--dsw-alias-bg-layer-3, #fff);
  color: var(--dsw-alias-label-primary, #172033);
  box-shadow: 0 24px 80px rgba(0,0,0,.28);
  font-size: 14px; line-height: 22px; outline: none;
}
.dsr-dialog--trash { display: flex; flex-direction: column; overflow: hidden; }
.dsr-dialog--trash > header, .dsr-dialog--trash > footer { flex: 0 0 auto; }
.dsr-dialog--trash > #dsr-dialog-description { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
.dsr-dialog--trash > #dsr-dialog-description > :not(.dsr-trash-scroll) { flex: 0 0 auto; }
.dsr-dialog-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 16px; }
.dsr-kicker { margin: 0 0 4px; color: var(--dsw-alias-label-tertiary, #667085); font-size: 12px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; }
.dsr-dialog h2 { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; }
.dsr-x { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; border: 0; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-secondary, #667085); font-size: 24px; line-height: 1; cursor: pointer; }
.dsr-x:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(16,24,40,.06)); color: var(--dsw-alias-label-primary, #172033); }
.dsr-x--toast { width: 28px; height: 28px; font-size: 20px; }
.dsr-lead { margin: 0 0 12px; overflow-wrap: anywhere; }
.dsr-scope { margin: 0 0 12px; padding: 12px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 12px; background: var(--dsw-alias-bg-layer-2, rgba(16,24,40,.03)); }
.dsr-scope-row { display: flex; align-items: center; gap: 8px; font-weight: 600; }
.dsr-ellipsis { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsr-idline { margin-top: 4px; color: var(--dsw-alias-label-tertiary, #667085); font-size: 12px; font-family: var(--ds-font-family-code, "SF Mono", "JetBrains Mono", "Fira Code", Consolas, "Liberation Mono", Menlo, Courier, "PingFang SC", "Microsoft YaHei"); overflow-wrap: anywhere; }
.dsr-pill { flex: none; display: inline-flex; align-items: center; padding: 1px 7px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover, rgba(16,24,40,.06)); color: var(--dsw-alias-label-secondary, #475467); font-size: 12px; line-height: 1.5; }
.dsr-pill--root { color: var(--dsw-alias-brand-primary, #155eef); background: var(--dsw-alias-brand-primary-soft, rgba(21,94,239,.10)); }
.dsr-meta { margin-top: 10px; color: var(--dsw-alias-label-tertiary, #667085); font-size: 12px; }
.dsr-muted { color: var(--dsw-alias-label-tertiary, #667085); }
.dsr-tiny { font-size: 12px; }
.dsr-blockers { margin: 0 0 12px; padding: 10px 12px 10px 30px; border: 1px solid var(--dsw-alias-state-error-secondary, rgba(180,35,24,.25)); border-radius: 10px; background: var(--dsw-alias-state-error-tertiary, rgba(180,35,24,.06)); color: var(--dsw-alias-label-error, #b42318); }
.dsr-blockers li + li { margin-top: 4px; }
.dsr-alert { margin: 0 0 12px; padding: 10px 12px; border: 1px solid var(--dsw-alias-state-error-secondary, rgba(180,35,24,.25)); border-radius: 10px; background: var(--dsw-alias-state-error-tertiary, rgba(180,35,24,.06)); color: var(--dsw-alias-label-error, #b42318); overflow-wrap: anywhere; }
.dsr-loading { display: flex; align-items: center; gap: 10px; min-height: 80px; color: var(--dsw-alias-label-secondary, #475467); }
.dsr-spinner { width: 16px; height: 16px; flex: none; box-sizing: border-box; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: dsr-spin .8s linear infinite; }
@keyframes dsr-spin { to { transform: rotate(360deg); } }
.dsr-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; margin-top: 20px; }
.dsr-btn { box-sizing: border-box; min-height: 36px; padding: 0 14px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.16)); border-radius: 8px; background: transparent; color: var(--dsw-alias-label-primary, #172033); font: inherit; font-size: 14px; line-height: 22px; cursor: pointer; }
.dsr-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(16,24,40,.06)); }
.dsr-btn:disabled, .dsr-x:disabled { opacity: .5; cursor: default; }
.dsr-btn--primary { border-color: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #155eef)); background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #155eef)); color: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-label-on-brand, #fff)); }
.dsr-btn--primary:hover:not(:disabled) { background: var(--dsw-static-neutral-bluish-700, var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary-hover, #0d4fcc))); }
body[data-ds-dark-theme] .dsr-btn--primary:hover:not(:disabled) { background: var(--dsw-static-neutral-bluish-400, var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary-hover, #0d4fcc))); }
.dsr-btn--danger { border-color: var(--dsw-alias-state-error-primary, #b42318); background: var(--dsw-alias-state-error-primary, #b42318); color: var(--dsw-alias-label-primary-foreground, #fff); }
.dsr-btn--danger:hover:not(:disabled) { background: #a00d0d; background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #b42318) 68%, #000); }
body[data-ds-dark-theme] .dsr-btn--danger:hover:not(:disabled) { background: #f79c9c; background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #b42318) 60%, #fff); }
.dsr-btn--danger-quiet { border-color: var(--dsw-alias-state-error-secondary, rgba(180,35,24,.3)); color: var(--dsw-alias-label-error, #b42318); }
.dsr-btn--danger-quiet:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger, rgba(180,35,24,.06)); }
.dsr-btn--small { min-height: 28px; padding: 0 10px; font-size: 12px; line-height: 18px; }
.dsr-management-options { display: grid; gap: 8px; min-width: 0; padding: 0; border: 0; margin: 12px 0; }
.dsr-management-options > legend { padding: 0; margin-bottom: 8px; }
.dsr-management-option { display: flex; align-items: flex-start; gap: 8px; padding: 8px 12px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 8px; cursor: pointer; }
.dsr-management-option > input { margin-top: 3px; }
.dsr-option-detail { display: block; }
.dsr-btn--left { margin-right: auto; }
.dsr-retention-card { margin: 0 0 12px; padding: 12px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 12px; background: var(--dsw-alias-bg-layer-2, rgba(16,24,40,.03)); }
.dsr-retention-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; }
.dsr-retention-title-wrap { display: inline-flex; align-items: center; gap: 6px; min-width: 0; color: var(--dsw-alias-label-primary, #172033); }
.dsr-retention-icon { display: inline-flex; flex: none; align-items: center; justify-content: center; color: var(--dsw-alias-label-tertiary, #667085); }
.dsr-retention-title { margin: 0; font-size: 13px; line-height: 18px; font-weight: 600; }
.dsr-retention-options { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 9px; background: var(--dsw-alias-bg-layer-3, #fff); }
.dsr-retention-option { appearance: none; box-sizing: border-box; min-height: 24px; padding: 3px 10px; border: 0; border-radius: 7px; background: transparent; color: var(--dsw-alias-label-secondary, #475467); font: inherit; font-size: 12px; line-height: 18px; white-space: nowrap; cursor: pointer; transition: background-color 150ms ease, color 150ms ease; }
.dsr-retention-option:hover:not(:disabled):not([aria-checked="true"]) { background: var(--dsw-alias-interactive-bg-hover, rgba(16,24,40,.06)); color: var(--dsw-alias-label-primary, #172033); }
.dsr-retention-option[aria-checked="true"] { background: var(--dsw-alias-brand-primary-soft, rgba(21,94,239,.10)); color: var(--dsw-alias-brand-primary, #155eef); font-weight: 600; }
.dsr-retention-option:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #155eef); outline-offset: 1px; }
.dsr-retention-option:disabled { opacity: .5; cursor: default; }
.dsr-retention-desc { margin: 8px 0 0; color: var(--dsw-alias-label-tertiary, #667085); font-size: 12px; line-height: 18px; }
.dsr-retention-warning { margin: 0 0 12px; padding: 8px 12px; border-radius: 10px; background: var(--dsw-alias-state-error-tertiary, rgba(180,35,24,.06)); color: var(--dsw-alias-label-error, #b42318); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.dsr-status-line { display: flex; align-items: center; gap: 6px; margin: 0 0 12px; color: var(--dsw-alias-label-tertiary, #667085); font-size: 12px; line-height: 18px; }
.dsr-status-line::before { content: ""; flex: none; width: 6px; height: 6px; border-radius: 50%; background: currentColor; opacity: .55; }
.dsr-status-line--active { color: var(--dsw-alias-brand-primary, #155eef); }
.dsr-status-line--warning { color: var(--dsw-alias-label-error, #b42318); }
.dsr-retention-banner { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; margin: 0 0 12px; padding: 8px 10px 8px 12px; border: 1px solid var(--dsw-alias-state-error-secondary, rgba(180,35,24,.25)); border-radius: 10px; background: var(--dsw-alias-state-error-tertiary, rgba(180,35,24,.06)); color: var(--dsw-alias-label-error, #b42318); font-size: 12px; line-height: 18px; }
.dsr-retention-banner-text { min-width: 0; overflow-wrap: anywhere; }
.dsr-retention-confirm-box { display: flex; align-items: flex-start; gap: 10px; margin: 4px 0 0; padding: 12px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 10px; background: var(--dsw-alias-bg-layer-2, rgba(16,24,40,.03)); }
.dsr-retention-confirm-icon { flex: none; display: inline-flex; align-items: center; justify-content: center; margin-top: 1px; color: var(--dsw-alias-brand-primary, #155eef); }
.dsr-retention-confirm-copy { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.dsr-retention-confirm-lead { margin: 0; color: var(--dsw-alias-label-primary, #172033); font-size: 13px; line-height: 20px; font-weight: 600; overflow-wrap: anywhere; }
.dsr-note { margin: 0; font-size: 12px; line-height: 18px; }
.dsr-trash-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; margin-top: 12px; padding: 8px 12px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 10px; background: var(--dsw-alias-bg-layer-2, rgba(16,24,40,.03)); font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary, #475467); }
.dsr-check { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; cursor: pointer; }
.dsr-check-input { flex: none; width: 16px; height: 16px; margin: 0; accent-color: var(--dsw-alias-brand-primary, #155eef); cursor: pointer; }
.dsr-selected-count { min-width: 5em; white-space: nowrap; font-variant-numeric: tabular-nums; }
.dsr-bulk-actions { display: flex; flex: 1 1 auto; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.dsr-trash-list { margin: 12px 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 8px; }
.dsr-trash-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable; margin: 0 -8px; padding: 0 8px; border-radius: 8px; }
.dsr-trash-scroll:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #155eef); outline-offset: 2px; }
.dsr-pager { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 10px; margin-top: 12px; }
.dsr-page-info { color: var(--dsw-alias-label-tertiary, #667085); font-size: 12px; white-space: nowrap; }
.dsr-trash-item { display: flex; align-items: center; gap: 12px; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 12px; background: var(--dsw-alias-bg-layer-2, rgba(16,24,40,.03)); }
.dsr-trash-item[data-selected="true"] { border-color: var(--dsw-alias-brand-primary, #155eef); background: var(--dsw-alias-brand-primary-soft, rgba(21,94,239,.08)); }
.dsr-trash-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.dsr-trash-title { margin: 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; line-height: 22px; font-weight: 500; }
.dsr-trash-meta { line-height: 1.4; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dsr-item-actions { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; }
@media (max-width: 430px) {
  .dsr-retention-head { align-items: stretch; }
  .dsr-retention-options { display: flex; width: 100%; }
  .dsr-retention-option { flex: 1 1 0; padding-left: 4px; padding-right: 4px; text-align: center; }
  .dsr-bulk-actions { flex-basis: 100%; justify-content: flex-start; }
  .dsr-item-actions { flex-direction: column; align-items: stretch; gap: 4px; }
  .dsr-item-actions .dsr-btn--small { min-height: 28px; padding: 0 8px; font-size: 12px; }
}
.dsr-empty { padding: 32px 12px; text-align: center; color: var(--dsw-alias-label-tertiary, #667085); }
.dsr-empty-title { margin: 10px 0 4px; color: var(--dsw-alias-label-primary, #172033); font-weight: 600; }
.dsr-tip { margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.08)); color: var(--dsw-alias-label-tertiary, #667085); font-size: 12px; }
.dsr-danger-line { margin: 0 0 12px; color: var(--dsw-alias-label-error, #b42318); font-weight: 600; }
.dsr-not-touch { margin-top: 12px; padding: 10px 12px; border-radius: 10px; background: var(--dsw-alias-bg-layer-2, rgba(16,24,40,.03)); color: var(--dsw-alias-label-secondary, #475467); font-size: 12px; }
.dsr-toast { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); z-index: 1300; -webkit-app-region: no-drag; box-sizing: border-box; width: max-content; max-width: min(560px, calc(100vw - 32px)); display: flex; align-items: center; gap: 14px; padding: 10px 12px 10px 16px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); border-radius: 12px; background: var(--dsw-alias-toast-bg, #172033); color: var(--dsw-alias-toast-label, #fff); box-shadow: 0 12px 36px rgba(0,0,0,.22); font-size: 14px; line-height: 1.5; }
.dsr-toast--error { border-color: var(--dsw-alias-state-error-primary, #b42318); }
.dsr-toast-text { min-width: 0; display: flex; flex-direction: column; }
.dsr-toast-text span { margin-top: 2px; opacity: .8; font-size: 12px; }
.dsr-toast-warnings { margin-top: 4px; font-size: 12px; }
.dsr-toast-warnings summary { cursor: pointer; opacity: .85; }
.dsr-toast-warnings summary:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
.dsr-toast-warnings ul { margin: 4px 0 0; padding-left: 18px; max-height: 120px; overflow: auto; overflow-wrap: anywhere; }
.dsr-toast-actions { display: flex; align-items: center; gap: 6px; flex: none; }
.dsr-toast .dsr-btn { color: inherit; border-color: currentColor; }
.dsr-toast .dsr-x { color: inherit; }
.dsr-menu-item { box-sizing: border-box; display: flex; align-items: center; gap: 8px; width: 100%; padding: 7px 10px; border: 0; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-primary, #172033); font: inherit; font-size: 14px; line-height: 1.4; text-align: left; cursor: pointer; }
.dsr-menu-item:hover, .dsr-menu-item:focus-visible { background: var(--dsw-alias-interactive-bg-hover, rgba(16,24,40,.06)); outline: none; }
.dsr-footer-btn { box-sizing: border-box; display: flex; flex: 0 0 auto; align-items: center; gap: var(--dsh-sidebar-label-gap, 6px); width: 100%; min-width: 0; height: 34px; margin: 4px 0; padding: 0 calc(var(--dsh-sidebar-row-padding, 12px) - var(--dsh-sidebar-paint-inset, 3px)); border: none; border-inline: var(--dsh-sidebar-paint-inset, 3px) solid transparent; border-radius: 12px; overflow: hidden; background: transparent; background-clip: padding-box; color: var(--dsw-alias-label-tertiary, #667085); font: inherit; font-size: 14px; line-height: 22px; cursor: pointer; }
.dsr-footer-btn:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(16,24,40,.06)); color: var(--dsw-alias-label-primary, #172033); }
.dsr-footer-btn--rail { width: 36px; height: 36px; margin: 0; padding: 0; border: 0; border-radius: 12px; justify-content: center; flex: none; }
.dsr-footer-label { white-space: nowrap; }
.dsr-count { display: inline-flex; align-items: center; justify-content: center; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px; background: var(--dsw-alias-brand-primary, #155eef); color: var(--dsw-alias-label-on-brand, #fff); font-size: 11px; line-height: 1; }
.dsr-menu-item:focus-visible, .dsr-footer-btn:focus-visible, .dsr-btn:focus-visible, .dsr-x:focus-visible, .dsr-check-input:focus-visible, .dsr-toast-warnings summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #155eef); outline-offset: 2px; }
@media (prefers-reduced-motion: reduce) {
  .dsr-spinner { animation: none; }
  .dsr-dialog, .dsr-toast { transition: none; }
}
`;

    function apply(ctx) {
      if (store) store.dispose();
      store = new RecycleStore(ctx);
      const currentStore = store;
      if (typeof ctx.effect === "function") {
        ctx.effect(() => () => currentStore.dispose());
      }
      ctx.slots.inject(SESSION_MENU_SLOT, () =>
        ctx.slots.register(
          { name: SESSION_MENU_SLOT, id: "dsh-session-record-recycle.delete", order: 50 },
          SessionMenuItem,
        ),
      );
      ctx.slots.inject(FOOTER_SLOT, () =>
        ctx.slots.register(
          { name: FOOTER_SLOT, id: "dsh-session-record-recycle.footer", order: 50 },
          FooterAction,
        ),
      );
      ctx.slots.inject(OVERLAY_SLOT, () =>
        ctx.slots.register(
          { name: OVERLAY_SLOT, id: "dsh-session-record-recycle.overlay", order: 50 },
          OverlayRoot,
        ),
      );
      ctx.slots.inject(PLUGIN_DETAIL_ACTIONS_SLOT, () =>
        ctx.slots.register(
          { name: PLUGIN_DETAIL_ACTIONS_SLOT, id: "dsh-session-record-recycle.management", order: 50 },
          ManagementActions,
        ),
      );
      void store.refreshState();
    }

    // 仅用于 Node 单元测试，不属于插件对外 API。
    return {
      inject: ["slots", "sessions", "workspaces", "uiWorkspace"],
      apply,
      __testing: {
        RecycleStore,
        getStore: () => store,
        formatBytes,
        formatTime,
        shortId,
        TRASH_PAGE_SIZE,
        paginateTrash,
        SessionMenuItemRow,
        FooterAction,
        OverlayRoot,
      },
    };
  },
});
