import { colors } from "crosswing/colors";
import { fonts } from "crosswing/fonts";
import { useConfirm } from "crosswing/modals/confirm";
import { describeRunning } from "miks/shared/background";
import { styled } from "styled-components";
import { daemon, useMacs, useTarget } from "./daemon";
import { getSettings } from "./settings";

/**
 * Restart daemon…, for this window's: the Mac app's own, or where there's
 * none (the iOS app, a browser) the same over the socket. Every tab comes
 * back, so it always asks (the "…"), naming what won't, or would be cut off
 * mid-task.
 */
export function useRestartDaemon(): () => void {
  const target = useTarget();
  const name = useMacs().find((mac) => mac.active)?.name ?? target?.name ?? null;

  const confirm = useConfirm((lost: string[]) => ({
    title: name ? `Restart ${name}'s daemon?` : "Restart the daemon?",
    message:
      lost.length > 0
        ? "Every tab comes back, but restarting stops what's running in these:"
        : "Every tab comes back as it was, with its history and Claude session.",
    children: lost.length > 0 && (
      <StyledLost>
        {lost.slice(0, 8).map((line) => (
          <li key={line}>{line}</li>
        ))}
        {lost.length > 8 && <li>and {lost.length - 8} more</li>}
      </StyledLost>
    ),
    destructiveText: "Restart",
    onConfirm: () => daemon.send({ type: "restart" }),
  }));

  return async () => {
    if (window.miks?.restartDaemon) return window.miks.restartDaemon();
    if (!daemon.speaks(11)) {
      await window.miks?.confirm({
        message: `${name ?? "This Mac"}'s Miks can't restart from here`,
        detail: "Update Miks there and restart its daemon there once.",
        button: "OK",
      });
      return;
    }
    const running = await daemon.running();
    confirm.show(describeRunning(running ?? [], { restored: true, prefix: getSettings().hidePathPrefix, home: daemon.getSnapshot().state?.home ?? null }));
  };
}

/** What a restart would stop, in its dialog. */
const StyledLost = styled.ul`
  margin: 0;
  padding: 12px 16px 12px 32px;
  color: ${colors.textSecondary()};
  font: ${fonts.display({ size: 13, line: "18px" })};
  overflow-wrap: anywhere;
`;
