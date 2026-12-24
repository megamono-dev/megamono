import {
  appleXcodeArguments,
  selectAppleTestDestination,
  type AppleXcodeOptions,
} from './xcode';
import { defaultAppleDestination } from '../../lib/platforms';

const iphone = '00000000-0000-0000-0000-000000000001';
const ipad = '00000000-0000-0000-0000-000000000002';
const watch = '00000000-0000-0000-0000-000000000003';
const inventory = {
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-17-0': [
      {
        udid: iphone,
        name: 'Renamed Phone',
        deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
        state: 'Shutdown',
        isAvailable: true,
      },
    ],
    'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [
      {
        udid: ipad,
        name: 'My tablet',
        deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPad-Pro',
        state: 'Booted',
        isAvailable: true,
      },
    ],
    'com.apple.CoreSimulator.SimRuntime.watchOS-27-2': [
      { udid: watch, name: 'Watch', state: 'Shutdown', isAvailable: true },
    ],
  },
};

describe('platform-aware Xcode destinations', () => {
  it('selects available simulator ids and respects iPad/iPhone families', () => {
    expect(selectAppleTestDestination('ios', inventory)).toBe(
      `platform=iOS Simulator,id=${ipad}`,
    );
    expect(selectAppleTestDestination('ios', inventory, 'iphone')).toBe(
      `platform=iOS Simulator,id=${iphone}`,
    );
    expect(selectAppleTestDestination('ipados', inventory)).toBe(
      `platform=iOS Simulator,id=${ipad}`,
    );
    expect(selectAppleTestDestination('watchos', inventory)).toBe(
      `platform=watchOS Simulator,id=${watch}`,
    );
    expect(selectAppleTestDestination('macos', null)).toBe('platform=macOS');
  });
  it('compares deployment minimums using the OS version in device-specific runtime identifiers', () => {
    const devices = {
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4': [
          {
            udid: iphone,
            name: 'iPhone Duo',
            state: 'Shutdown',
            isAvailable: true,
          },
        ],
      },
    };
    expect(selectAppleTestDestination('ios', devices, 'iphone', '27.2')).toBe(
      `platform=iOS Simulator,id=${iphone}`,
    );
    expect(() =>
      selectAppleTestDestination('ios', devices, 'iphone', '27.2.1'),
    ).toThrow('No available');
  });
  it('does not select unavailable, too-old, malformed or wrong-platform simulators', () => {
    expect(() =>
      selectAppleTestDestination('ios', inventory, 'iphone', '18.0'),
    ).toThrow('No available iOS Simulator');
    expect(() => selectAppleTestDestination('tvos', inventory)).toThrow(
      'Install a simulator runtime',
    );
    expect(() =>
      selectAppleTestDestination('ios', {
        devices: {
          'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [
            {
              udid: iphone,
              name: 'iPhone',
              state: 'Booted',
              isAvailable: false,
            },
            { udid: 'not-a-device-id', name: 'iPhone', isAvailable: true },
          ],
        },
      }),
    ).toThrow('No available');
    expect(() => selectAppleTestDestination('ios', {})).toThrow(
      'device inventory',
    );
  });
  it.each(['ios', 'ipados', 'watchos', 'tvos', 'visionos'] as const)(
    'uses simulator builds and device archives for %s',
    (platform) => {
      expect(defaultAppleDestination(platform, 'build')).toContain(
        'generic/platform=',
      );
      expect(defaultAppleDestination(platform, 'build')).toContain('Simulator');
      expect(defaultAppleDestination(platform, 'archive')).not.toContain(
        'Simulator',
      );
    },
  );
});

describe('Xcode executor arguments', () => {
  const options: AppleXcodeOptions = {
    action: 'build',
    container: 'apps/apple/Example.xcodeproj',
    scheme: 'Example',
    platform: 'ios',
    derivedDataPath: '.nx/apple/example',
  };
  it('passes explicit arguments, unsigned validation, Release archives and destinations without a shell', () => {
    const args = appleXcodeArguments(
      {
        ...options,
        action: 'archive',
        archivePath: '.nx/apple/Example.xcarchive',
        codeSigningAllowed: false,
      },
      'generic/platform=iOS',
    );
    expect(args).toContain('Release');
    expect(args).toContain('CODE_SIGNING_ALLOWED=NO');
    expect(args.at(-1)).toBe('archive');
    expect(args).toContain('generic/platform=iOS');
    expect(
      appleXcodeArguments(
        {
          ...options,
          configuration: 'Profile',
          destination: 'platform=iOS Simulator,id=abc',
        },
        'platform=iOS Simulator,id=abc',
      ),
    ).toContain('Profile');
  });
  it('puts extra arguments just before the action, each as one argument', () => {
    const extra = ['-only-testing:Example Tests/One', '-test-iterations', '2'];
    const plain = appleXcodeArguments(options, 'platform=macOS');
    expect(
      appleXcodeArguments(
        { ...options, xcodebuildArgs: extra },
        'platform=macOS',
      ),
    ).toEqual([...plain.slice(0, -1), ...extra, 'build']);
    expect(
      appleXcodeArguments({ ...options, xcodebuildArgs: [] }, 'platform=macOS'),
    ).toEqual(plain);
  });
  it.each([
    { xcodebuildArgs: '-quiet' },
    { xcodebuildArgs: [''] },
    { xcodebuildArgs: [3] },
    { container: '../Outside.xcodeproj' },
    { derivedDataPath: '/tmp/outside' },
    { action: 'archive', archivePath: '../Outside.xcarchive' },
    { action: 'archive' },
    { scheme: '' },
  ])('rejects invalid direct invocations: %j', (invalid) => {
    expect(() =>
      appleXcodeArguments(
        { ...options, ...invalid } as AppleXcodeOptions,
        'platform=macOS',
      ),
    ).toThrow();
  });
});
