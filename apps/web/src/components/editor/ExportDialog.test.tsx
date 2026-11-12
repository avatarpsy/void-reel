import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

// The device probe needs WebGL/WebCodecs; the tab bodies don't.
vi.mock("@openreel/core", () => ({
  getDeviceProfile: () => new Promise(() => {}),
  estimateExportTime: () => null,
  runBenchmark: async () => {},
  getCodecRecommendations: () => [],
  formatDeviceSummary: () => "",
  shouldRecommendBenchmark: () => false,
}));

import { ExportDialog } from "./ExportDialog";

describe("ExportDialog", () => {
  it("shows the Presets and Custom tab bodies (B8)", () => {
    render(<ExportDialog isOpen onClose={() => {}} onExport={() => {}} duration={10} />);

    expect(screen.getByText("For Your Video")).toBeInTheDocument();

    fireEvent.mouseDown(screen.getByRole("tab", { name: /Custom/ }), { button: 0 });
    expect(screen.getByText("Bitrate (kbps)")).toBeInTheDocument();
  });
});
