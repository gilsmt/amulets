import {
    createClipboard,
    createHostClipboard,
    createRendererClipboardAdapter,
    type CliRenderer,
    type ClipboardService,
} from "@opentui/core";

const CLIPBOARD_TIMEOUT_MS = 2_000;

export function createClipboardWriter(renderer: CliRenderer) {
    let service: ClipboardService | null = null;
    let hostUnavailable = false;
    let disposed = false;
    let writeEpoch = 0;
    const terminal = createRendererClipboardAdapter(renderer);

    function disposeService(): void {
        const active = service;
        service = null;
        if (active) {
            void active.dispose().catch(() => {});
        }
    }

    async function writeText(text: string): Promise<boolean> {
        if (disposed) return false;
        const epoch = ++writeEpoch;
        if (!terminal.remote && !hostUnavailable) {
            try {
                service ??= createClipboard({
                    host: createHostClipboard({
                        timeoutMs: CLIPBOARD_TIMEOUT_MS,
                    }),
                    terminal,
                });
                const res = await service.writeText(text, {
                    destination: "best-available",
                });
                if (disposed || writeEpoch !== epoch) return false;
                return (
                    res.host.status === "written" ||
                    res.terminal.status === "attempted"
                );
            } catch {
                if (disposed || writeEpoch !== epoch) return false;
                hostUnavailable = true;
                disposeService();
            }
        }
        if (disposed || writeEpoch !== epoch) return false;
        return terminal.writeText(text, "clipboard").status === "attempted";
    }

    function dispose(): void {
        disposed = true;
        disposeService();
    }

    return { writeText, dispose };
}
