// The segmented control and its Expo registration are from T3 Native Controls.
// Copyright (c) 2026 T3 Tools Inc. See mobile/LICENSE.t3code.
import ExpoModulesCore
import UIKit

public final class BreadboardControlsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("BreadboardControls")

    View(T3SegmentedControlView.self) {
      ViewName("SegmentedControl")
      Events("onSelectionChange")
      Prop("labels") { (view: T3SegmentedControlView, value: [String]) in view.labels = value }
      Prop("selectedIndex") { (view: T3SegmentedControlView, value: Int) in view.selectedIndex = value }
      Prop("textColor") { (view: T3SegmentedControlView, value: UIColor) in view.textColor = value }
      Prop("mutedColor") { (view: T3SegmentedControlView, value: UIColor) in view.mutedColor = value }
      Prop("appearance") { (view: T3SegmentedControlView, value: String) in view.appearance = value }
    }

    View(BreadboardSymbolButton.self) {
      ViewName("SymbolButton")
      Events("onActivate")
      Prop("symbol") { (view: BreadboardSymbolButton, value: String) in view.symbol = value }
      Prop("title") { (view: BreadboardSymbolButton, value: String) in view.title = value }
      Prop("compact") { (view: BreadboardSymbolButton, value: Bool) in view.compact = value }
      Prop("label") { (view: BreadboardSymbolButton, value: String) in view.button.accessibilityLabel = value }
      Prop("enabled") { (view: BreadboardSymbolButton, value: Bool) in view.button.isEnabled = value }
      Prop("variant") { (view: BreadboardSymbolButton, value: String) in view.variant = value }
      Prop("accent") { (view: BreadboardSymbolButton, value: UIColor) in view.accent = value }
    }
  }
}

// Keep highlighting, pointer interaction, focus and VoiceOver with UIButton.
// UIKit takes care of the glass shape and motion as the button is pressed.
final class BreadboardSymbolButton: ExpoView {
  let button = UIButton(type: .system)
  let onActivate = EventDispatcher()
  var symbol = "plus" { didSet { if symbol != oldValue { configure() } } }
  var title = "" { didSet { if title != oldValue { configure() } } }
  var compact = false { didSet { if compact != oldValue { configure() } } }
  var accent: UIColor = .systemGreen { didSet { if accent != oldValue { configure() } } }
  var variant = "normal" { didSet { if variant != oldValue { configure() } } }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    addSubview(button)
    button.addTarget(self, action: #selector(activated), for: .primaryActionTriggered)
    NotificationCenter.default.addObserver(self, selector: #selector(configure),
      name: UIAccessibility.reduceTransparencyStatusDidChangeNotification, object: nil)
    NotificationCenter.default.addObserver(self, selector: #selector(configure),
      name: UIContentSizeCategory.didChangeNotification, object: nil)
    configure()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    button.frame = bounds
  }

  @objc private func activated() { onActivate([:]) }

  @objc private func configure() {
    let prominent = variant == "prominent"
    var config: UIButton.Configuration = prominent ? .filled() : .gray()
    #if compiler(>=6.2)
    if #available(iOS 26.0, *), !UIAccessibility.isReduceTransparencyEnabled {
      config = prominent ? .prominentGlass() : .glass()
    }
    #endif
    if variant == "plain" { config = .plain() }
    config.cornerStyle = .capsule
    config.contentInsets = .zero
    button.tintColor = accent
    if !prominent { config.baseForegroundColor = title.isEmpty ? .label : accent }
    if !title.isEmpty {
      let font = UIFontMetrics(forTextStyle: .body).scaledFont(for: .systemFont(ofSize: compact ? 14 : 16, weight: .semibold))
      config.title = title
      config.titleAlignment = .center
      config.titleLineBreakMode = .byWordWrapping
      config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { attributes in
        var updated = attributes
        updated.font = font
        return updated
      }
      config.imagePadding = 7
      let padding: CGFloat = compact ? 12 : 16
      config.contentInsets = NSDirectionalEdgeInsets(top: 6, leading: padding, bottom: 6, trailing: padding)
    }
    if !symbol.isEmpty {
      let size: CGFloat = compact ? 15 : 17
      config.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: size, weight: .medium))
    }
    button.configuration = config
  }
}
