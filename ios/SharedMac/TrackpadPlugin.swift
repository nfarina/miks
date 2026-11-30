// @chatwing
import AppKit

// Tells the web when fingers touch and leave the trackpad, which wheel events
// can't: a two-finger swipe arrives as wheel deltas, and the momentum macOS
// adds after the fingers lift arrives as more of the same. Knowing the phase,
// a swipe through a nav stack can follow the fingers for as long as they're
// down, decide the moment they lift, and ignore the coasting that follows,
// as a touch swipe does on iOS (see useSwipe's `wheel`).
//
// Sent as `trackpad_onPhase("began" | "ended" | "momentum")`.
class TrackpadPlugin: WebAppPlugin, WindowAttachingPlugin {
    override var name: String {
        return "trackpad"
    }

    private var monitor: Any?
    private weak var window: NSWindow?

    override var features: [String: Any] {
        return ["available": true]
    }

    func attach(to window: NSWindow) {
        guard monitor == nil else { return }
        self.window = window

        monitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] event in
            self?.forward(event)
            return event
        }
    }

    private func forward(_ event: NSEvent) {
        // A mouse wheel has no phases, and other windows aren't ours.
        guard event.hasPreciseScrollingDeltas, event.window === window else { return }

        let phase: String
        if event.phase.contains(.mayBegin) || event.phase.contains(.began) {
            phase = "began"
        } else if event.phase.contains(.ended) || event.phase.contains(.cancelled) {
            phase = "ended"
        } else if event.momentumPhase.contains(.began) {
            phase = "momentum"
        } else {
            return
        }

        sendToPluginListener("onPhase", args: "\"\(phase)\"")
    }

    override func handleMessage(name: String, body: [String: Any]) -> Bool {
        return false
    }

    deinit {
        if let monitor { NSEvent.removeMonitor(monitor) }
    }
}
