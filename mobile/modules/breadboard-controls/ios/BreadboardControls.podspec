Pod::Spec.new do |s|
  s.name = 'BreadboardControls'
  s.version = '0.1.0'
  s.summary = 'Native navigation and reading controls for Breadboard.'
  s.description = 'UIKit controls adapted from T3 Code for the Breadboard Expo app.'
  s.author = 'Breadboard'
  s.license = { :type => 'MIT', :text => File.read(File.expand_path('../../../LICENSE.t3code', __dir__)) }
  s.homepage = 'https://github.com/kuzeyatay/breadboard/tree/mobile/ios-personal'
  s.platforms = { :ios => '16.4' }
  s.source = { :git => 'https://github.com/kuzeyatay/breadboard.git', :branch => 'mobile/ios-personal' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = '**/*.swift'
end
