// dsh-skydive-voice · desktop status overlay (v0.4)
//
// Shown by the Host only while the DSH desktop main window is minimized.
// Top: small status capsule (phase orb + Chinese state + pause/restore buttons).
// Bottom: a live text box showing the recent voice conversation — the user's
// utterance and the assistant's (short) reply, so you can keep talking without
// restoring the main window.
//
// Build: swiftc -O -o ../bin/skydive-voice-overlay overlay.swift
// Run:   skydive-voice-overlay --origin http://127.0.0.1:51369 --token <token>

import AppKit
import Foundation

func argValue(_ flag: String) -> String? {
    let a = CommandLine.arguments
    if let i = a.firstIndex(of: flag), i + 1 < a.count { return a[i + 1] }
    return nil
}

let origin = (argValue("--origin") ?? "http://127.0.0.1:51369").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
let token = argValue("--token") ?? ""
/// Test-only: force a phase (listening/thinking/working/paused) without asking the Host.
let previewPhase = argValue("--preview")

func rgba(_ hex: UInt32, _ alpha: CGFloat = 1) -> NSColor {
    NSColor(calibratedRed: CGFloat((hex >> 16) & 0xff) / 255,
            green: CGFloat((hex >> 8) & 0xff) / 255,
            blue: CGFloat(hex & 0xff) / 255,
            alpha: alpha)
}

struct PhaseStyle {
    let title: String
    let symbol: String
    let color: NSColor
    let animation: String   // "pulse" | "breathe" | "spin" | "none"
}

let PHASES: [String: PhaseStyle] = [
    "listening": PhaseStyle(title: "在听", symbol: "ear.fill", color: rgba(0x1E8E3E), animation: "pulse"),
    "thinking": PhaseStyle(title: "在想", symbol: "brain.head.profile", color: rgba(0x7A3E9D), animation: "breathe"),
    "working": PhaseStyle(title: "在干", symbol: "wrench.and.screwdriver.fill", color: rgba(0xC05A00), animation: "spin"),
    "paused": PhaseStyle(title: "已暂停", symbol: "mic.slash.fill", color: rgba(0x5F6B7A), animation: "none"),
    "idle": PhaseStyle(title: "未收音", symbol: "mic", color: rgba(0x5F6B7A), animation: "none"),
]

final class OrbView: NSView {
    var onClick: (() -> Void)?
    private var startMouse: NSPoint?
    private var startOrigin: NSPoint?
    private var moved = false

    override func mouseDown(with event: NSEvent) {
        startMouse = NSEvent.mouseLocation
        startOrigin = window?.frame.origin
        moved = false
    }

    override func mouseDragged(with event: NSEvent) {
        guard let s = startMouse, let o = startOrigin, let w = window else { return }
        let m = NSEvent.mouseLocation
        let dx = m.x - s.x, dy = m.y - s.y
        if !moved && abs(dx) + abs(dy) < 3 { return }
        moved = true
        w.setFrameOrigin(NSPoint(x: o.x + dx, y: o.y + dy))
    }

    override func mouseUp(with event: NSEvent) {
        let wasClick = !moved
        startMouse = nil
        startOrigin = nil
        moved = false
        if wasClick { onClick?() }
    }
}

final class DraggableEffectView: NSVisualEffectView {
    override var mouseDownCanMoveWindow: Bool { true }
}

final class DraggableVeilView: NSView {
    override var mouseDownCanMoveWindow: Bool { true }
}

final class FirstMouseButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { return true }
}

final class OverlayController: NSObject, NSApplicationDelegate {
    var panel: NSPanel!
    var root: NSVisualEffectView!
    var orb: OrbView!
    var iconView: NSImageView!
    var titleLabel: NSTextField!
    var subLabel: NSTextField!
    var pauseButton: FirstMouseButton!
    var restoreButton: FirstMouseButton!
    var collapseButton: FirstMouseButton!
    var dialogScroll: NSScrollView!
    var dialogText: NSTextView!
    var sep: NSBox!
    var veil: NSView!
    var timer: Timer?

    var paused = false
    var phase = "idle"
    var hasState = false
    var failCount = 0
    var busy = false
    var lastDialogSig = ""
    var collapsed = false

    let CW: CGFloat = 44

    let W: CGFloat = 380
    let HEAD: CGFloat = 56
    let BODY: CGFloat = 214
    var H: CGFloat { HEAD + BODY }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        buildPanel()
        applyPhase(previewPhase ?? "idle")
        panel.orderFrontRegardless()
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            self?.refresh()
        }
    }

    func buildPanel() {
        panel = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: W, height: H),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.title = "Skydive 语音"
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isMovableByWindowBackground = true
        panel.becomesKeyOnlyIfNeeded = true
        panel.isReleasedWhenClosed = false

        root = DraggableEffectView(frame: NSRect(x: 0, y: 0, width: W, height: H))
        root.material = .popover
        root.blendingMode = .behindWindow
        root.state = .active
        root.appearance = NSAppearance(named: .aqua)
        root.wantsLayer = true
        root.layer?.cornerRadius = 18
        root.layer?.masksToBounds = true
        root.layer?.borderWidth = 1.6
        root.layer?.borderColor = rgba(0x94A3B8, 0.85).cgColor
        panel.contentView = root

        // light veil matching macOS's light appearance: the translucent material
        // alone picked up the colourful wallpaper (washed out); this keeps the
        // panel light while giving text/accent a reliable background.
        veil = DraggableVeilView(frame: NSRect(x: 0, y: 0, width: W, height: H))
        veil.wantsLayer = true
        veil.layer?.backgroundColor = NSColor(calibratedWhite: 1.0, alpha: 0.80).cgColor
        veil.autoresizingMask = [.width, .height]
        root.addSubview(veil, positioned: .below, relativeTo: nil)

        let topY = H - HEAD

        // ── state orb (coloured circle + animated symbol) ───────────────
        orb = OrbView(frame: NSRect(x: 10, y: topY + (HEAD - 34) / 2, width: 34, height: 34))
        orb.wantsLayer = true
        orb.layer?.cornerRadius = 17
        orb.layer?.backgroundColor = rgba(0x5F6B7A, 0.16).cgColor
        orb.layer?.borderWidth = 1.6
        orb.layer?.borderColor = rgba(0x5F6B7A, 0.95).cgColor
        root.addSubview(orb)

        iconView = NSImageView(frame: NSRect(x: 7, y: 7, width: 20, height: 20))
        iconView.imageScaling = .scaleProportionallyUpOrDown
        iconView.wantsLayer = true
        orb.addSubview(iconView)

        // ── Chinese phase title + tiny secondary caption ───────────────
        titleLabel = NSTextField(labelWithString: "在听")
        titleLabel.font = NSFont.systemFont(ofSize: 15, weight: .semibold)
        titleLabel.textColor = NSColor(calibratedWhite: 0.06, alpha: 1.0)
        titleLabel.frame = NSRect(x: 53, y: topY + 25, width: 84, height: 19)
        root.addSubview(titleLabel)

        subLabel = NSTextField(labelWithString: "语音模式")
        subLabel.font = NSFont.systemFont(ofSize: 10, weight: .medium)
        subLabel.textColor = NSColor(calibratedWhite: 0.10, alpha: 0.62)
        subLabel.frame = NSRect(x: 53, y: topY + 11, width: 84, height: 13)
        root.addSubview(subLabel)

        // ── two translucent round buttons ──────────────────────────────
        let btnY = topY + (HEAD - 26) / 2
        collapseButton = roundButton(symbol: "chevron.up", x: W - 12 - 26,
                                     action: #selector(toggleCollapse), tip: "收起对话框", y: btnY)
        pauseButton = roundButton(symbol: "mic.slash.fill", x: W - 12 - 26 - 32,
                                  action: #selector(togglePause), tip: "暂停收音", y: btnY)
        restoreButton = roundButton(symbol: "arrow.up.right.square", x: W - 12 - 26 - 64,
                                    action: #selector(openDSH), tip: "打开 DSH", y: btnY)
        root.addSubview(collapseButton)
        root.addSubview(pauseButton)
        root.addSubview(restoreButton)

        // collapsed circle: click to expand, drag to move (handled in OrbView)
        orb.onClick = { [weak self] in
            guard let self = self else { return }
            if self.collapsed { self.setCollapsed(false) }
        }

        // ── separator between status and the conversation text box ──────
        sep = NSBox(frame: NSRect(x: 12, y: topY - 1, width: W - 24, height: 1))
        sep.boxType = .separator
        sep.isTransparent = true
        root.addSubview(sep)

        // ── live conversation text box ──────────────────────────────────
        dialogScroll = NSScrollView(frame: NSRect(x: 12, y: 8, width: W - 24, height: topY - 16))
        dialogScroll.drawsBackground = false
        dialogScroll.hasVerticalScroller = true
        dialogScroll.autohidesScrollers = true
        dialogScroll.borderType = .noBorder
        dialogScroll.autoresizingMask = [.width]

        dialogText = NSTextView(frame: NSRect(x: 0, y: 0, width: dialogScroll.frame.width,
                                              height: dialogScroll.frame.height))
        dialogText.isEditable = false
        dialogText.isSelectable = true
        dialogText.drawsBackground = false
        dialogText.isRichText = true
        dialogText.appearance = NSAppearance(named: .aqua)
        dialogText.textContainerInset = NSSize(width: 2, height: 4)
        dialogText.isVerticallyResizable = true
        dialogText.isHorizontallyResizable = false
        dialogText.autoresizingMask = [.width]
        dialogText.textContainer?.widthTracksTextView = true
        dialogText.textContainer?.containerSize = NSSize(width: dialogScroll.frame.width,
                                                         height: CGFloat.greatestFiniteMagnitude)
        dialogScroll.documentView = dialogText
        root.addSubview(dialogScroll)

        renderDialog([])

        if let f = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame {
            panel.setFrameOrigin(NSPoint(x: f.maxX - W - 16, y: f.maxY - H - 16))
        }
        if UserDefaults.standard.bool(forKey: "skydiveVoiceCollapsed") { setCollapsed(true) }
    }

    /** Switch between the big dialog box and the tiny 44×44 status orb. */
    func setCollapsed(_ value: Bool) {
        guard collapsed != value else { return }
        collapsed = value
        UserDefaults.standard.set(value, forKey: "skydiveVoiceCollapsed")
        let f = panel.frame
        let size = value ? NSSize(width: CW, height: CW) : NSSize(width: W, height: H)
        // Anchor towards the nearer horizontal edge: a circle on the left half
        // expands to the right (left edges line up), on the right half expands
        // to the left (right edges line up). Then clamp the whole window into
        // the screen so it can never hang off an edge.
        let screenF = (panel.screen ?? NSScreen.main ?? NSScreen.screens.first)?.visibleFrame
            ?? NSRect(x: 0, y: 0, width: 1470, height: 956)
        let onRightHalf = f.midX >= screenF.midX
        let rawX = onRightHalf ? f.maxX - size.width : f.minX
        let rawY = f.maxY - size.height
        let x = min(max(rawX, screenF.minX), screenF.maxX - size.width)
        let y = min(max(rawY, screenF.minY), screenF.maxY - size.height)
        panel.setFrame(NSRect(x: x, y: y, width: size.width, height: size.height), display: true)
        root.frame = NSRect(x: 0, y: 0, width: size.width, height: size.height)
        veil.frame = NSRect(x: 0, y: 0, width: size.width, height: size.height)
        root.layer?.cornerRadius = value ? CW / 2 : 18
        if value {
            orb.frame = NSRect(x: (CW - 34) / 2, y: (CW - 34) / 2, width: 34, height: 34)
        } else {
            let topY = H - HEAD
            orb.frame = NSRect(x: 10, y: topY + (HEAD - 34) / 2, width: 34, height: 34)
            titleLabel.frame = NSRect(x: 53, y: topY + 25, width: 84, height: 19)
            subLabel.frame = NSRect(x: 53, y: topY + 11, width: 84, height: 13)
            sep.frame = NSRect(x: 12, y: topY - 1, width: W - 24, height: 1)
            dialogScroll.frame = NSRect(x: 12, y: 8, width: W - 24, height: topY - 16)
            dialogText.frame = NSRect(x: 0, y: 0, width: dialogScroll.frame.width,
                                      height: dialogScroll.frame.height)
            let btnY = topY + (HEAD - 26) / 2
            collapseButton.frame = NSRect(x: W - 12 - 26, y: btnY, width: 26, height: 26)
            pauseButton.frame = NSRect(x: W - 12 - 26 - 32, y: btnY, width: 26, height: 26)
            restoreButton.frame = NSRect(x: W - 12 - 26 - 64, y: btnY, width: 26, height: 26)
        }
        for v in [titleLabel, subLabel, sep, dialogScroll, pauseButton, restoreButton, collapseButton] as [NSView?] {
            v?.isHidden = value
        }
    }

    @objc func toggleCollapse() { setCollapsed(!collapsed) }

    func roundButton(symbol: String, x: CGFloat, action: Selector, tip: String, y: CGFloat) -> FirstMouseButton {
        let b = FirstMouseButton()
        b.isBordered = false
        b.imagePosition = .imageOnly
        b.imageScaling = .scaleProportionallyDown
        let cfg = NSImage.SymbolConfiguration(pointSize: 12, weight: .semibold)
        b.image = NSImage(systemSymbolName: symbol, accessibilityDescription: tip)?.withSymbolConfiguration(cfg)
        b.contentTintColor = NSColor(calibratedWhite: 0.08, alpha: 1.0)
        b.wantsLayer = true
        b.layer?.backgroundColor = NSColor.black.withAlphaComponent(0.07).cgColor
        b.layer?.borderWidth = 1
        b.layer?.borderColor = NSColor.black.withAlphaComponent(0.20).cgColor
        b.layer?.cornerRadius = 13
        b.frame = NSRect(x: x, y: y, width: 26, height: 26)
        b.target = self
        b.action = action
        b.toolTip = tip
        b.setButtonType(.momentaryChange)
        return b
    }

    // ── state ─────────────────────────────────────────────────────────
    func refresh() {
        guard let url = URL(string: origin + "/api/voice-mode/overlay-state") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 2
        req.setValue(token, forHTTPHeaderField: "x-voice-token")
        URLSession.shared.dataTask(with: req) { [weak self] data, _, _ in
            guard let self = self else { return }
            if let data = data,
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                DispatchQueue.main.async {
                    self.failCount = 0
                    self.applyState(obj)
                }
            } else {
                DispatchQueue.main.async {
                    self.failCount += 1
                    if self.failCount > 25 { NSApp.terminate(nil) }
                }
            }
        }.resume()
    }

    func applyState(_ obj: [String: Any]) {
        paused = (obj["paused"] as? Bool) ?? false
        var p = (obj["phase"] as? String) ?? ""
        if p.isEmpty {
            // Older host payload (v0.2): derive an approximate phase.
            let running = (obj["running"] as? Bool) ?? false
            let enabled = (obj["enabled"] as? Bool) ?? false
            p = paused ? "paused" : running ? "thinking" : enabled ? "listening" : "idle"
        }
        applyPhase(previewPhase ?? p)

        if let d = obj["dialog"] as? [[String: Any]] {
            let sig = (try? JSONSerialization.data(withJSONObject: d, options: [.sortedKeys]))
                .flatMap { String(data: $0, encoding: .utf8) } ?? ""
            if sig != lastDialogSig {
                lastDialogSig = sig
                renderDialog(d)
            }
        }
    }

    func renderDialog(_ dialog: [[String: Any]]) {
        let body = NSMutableAttributedString()
        let para = NSMutableParagraphStyle()
        para.lineSpacing = 3
        para.paragraphSpacing = 9
        let baseFont = NSFont.systemFont(ofSize: 12.5)
        let smallFont = NSFont.systemFont(ofSize: 12.5, weight: .semibold)

        if dialog.isEmpty {
            let attr: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 12),
                .foregroundColor: NSColor(calibratedWhite: 0.0, alpha: 0.45),
                .paragraphStyle: para,
            ]
            body.append(NSAttributedString(string: "还没有对话。说话后，回答会显示在这里。", attributes: attr))
        } else {
            for item in dialog.suffix(10) {
                var text = (item["text"] as? String) ?? ""
                text = text.trimmingCharacters(in: .whitespacesAndNewlines)
                if text.isEmpty { continue }
                if text.count > 500 { text = String(text.prefix(500)) + "…" }
                let isUser = ((item["role"] as? String) ?? "assistant") == "user"
                let color: NSColor = isUser ? NSColor(calibratedWhite: 0.10, alpha: 0.92) : NSColor(calibratedWhite: 0.04, alpha: 1.0)
                body.append(NSAttributedString(string: isUser ? "你　" : "助手　", attributes: [
                    .font: smallFont,
                    .foregroundColor: isUser ? NSColor(calibratedWhite: 0.10, alpha: 0.55) : rgba(0x0E7490),
                    .paragraphStyle: para,
                ]))
                body.append(NSAttributedString(string: text + "\n", attributes: [
                    .font: baseFont,
                    .foregroundColor: color,
                    .paragraphStyle: para,
                ]))
            }
        }
        dialogText.textStorage?.setAttributedString(body)
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.dialogText.scrollToEndOfDocument(nil)
        }
    }

    func applyPhase(_ newPhase: String) {
        let st = PHASES[newPhase] ?? PHASES["idle"]!
        if hasState && newPhase == phase { return }
        phase = newPhase
        hasState = true

        titleLabel.stringValue = st.title
        root.layer?.borderColor = st.color.withAlphaComponent(0.90).cgColor
        orb.layer?.backgroundColor = st.color.withAlphaComponent(0.16).cgColor
        orb.layer?.borderColor = st.color.withAlphaComponent(1.0).cgColor
        iconView.contentTintColor = st.color

        let cfg = NSImage.SymbolConfiguration(pointSize: 15, weight: .semibold)
        iconView.image = NSImage(systemSymbolName: st.symbol, accessibilityDescription: st.title)?
            .withSymbolConfiguration(cfg)

        // pause button shows the action available right now
        let pname = paused ? "mic.fill" : "mic.slash.fill"
        let pcfg = NSImage.SymbolConfiguration(pointSize: 12, weight: .semibold)
        pauseButton.image = NSImage(systemSymbolName: pname, accessibilityDescription: paused ? "恢复收音" : "暂停收音")?
            .withSymbolConfiguration(pcfg)
        pauseButton.toolTip = paused ? "恢复收音" : "暂停收音"

        animate(st.animation)
    }

    var spinTimer: Timer?

    func animate(_ kind: String) {
        orb.layer?.removeAllAnimations()
        iconView.layer?.removeAllAnimations()
        spinTimer?.invalidate()
        spinTimer = nil
        iconView.frameCenterRotation = 0

        switch kind {
        case "pulse":
            // listening: soft breathing halo of the whole orb
            let a = CAKeyframeAnimation(keyPath: "opacity")
            a.values = [0.70, 1.0, 0.70]
            a.keyTimes = [0, 0.5, 1]
            a.duration = 1.35
            a.repeatCount = .infinity
            orb.layer?.add(a, forKey: "pulse")
        case "breathe":
            // thinking: slower, deeper breathing
            let a = CAKeyframeAnimation(keyPath: "opacity")
            a.values = [0.45, 1.0, 0.45]
            a.keyTimes = [0, 0.5, 1]
            a.duration = 1.7
            a.repeatCount = .infinity
            orb.layer?.add(a, forKey: "breathe")
        case "spin":
            // working: the wrench rotates around its centre (AppKit-native
            // frameCenterRotation avoids the layer anchorPoint pitfalls).
            let t = Timer(timeInterval: 1.0 / 30.0, repeats: true) { [weak self] _ in
                guard let self = self else { return }
                self.iconView.frameCenterRotation -= 5.0
            }
            RunLoop.main.add(t, forMode: .common)
            spinTimer = t
        default:
            break
        }
    }

    @objc func togglePause() {
        if busy { return }
        busy = true
        let body: [String: Any] = ["paused": !paused]
        guard let url = URL(string: origin + "/api/voice-mode/pause") else { busy = false; return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 4
        req.setValue(token, forHTTPHeaderField: "x-voice-token")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        URLSession.shared.dataTask(with: req) { [weak self] _, _, _ in
            DispatchQueue.main.async {
                self?.busy = false
                self?.refresh()
            }
        }.resume()
    }

    @objc func openDSH() {
        guard let url = URL(string: origin + "/api/voice-mode/restore-window") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 4
        req.setValue(token, forHTTPHeaderField: "x-voice-token")
        URLSession.shared.dataTask(with: req) { _, _, _ in
            DispatchQueue.main.async { [weak self] in self?.refresh() }
        }.resume()
    }
}

let app = NSApplication.shared
let controller = OverlayController()
app.delegate = controller
app.run()
