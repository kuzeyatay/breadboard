Pod::Spec.new do |s|
  s.name = 'BreadboardControls'
  s.version = '0.1.0'
  s.summary = 'Native navigation and reading controls for Breadboard.'
  s.description = 'UIKit controls adapted from T3 Code for the Breadboard Expo app.'
  s.author = 'Breadboard'
  s.license = { :type => 'MIT', :file => '../../../LICENSE.t3code' }
  s.homepage = 'https://github.com/pingdotgg/t3code'
  s.platforms = { :ios => '16.4' }
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = '**/*.swift'
end
