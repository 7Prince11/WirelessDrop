import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  DeviceEventEmitter,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  SafeAreaProvider,
  SafeAreaView,
  initialWindowMetrics,
} from 'react-native-safe-area-context';
import {
  android,
  connectTo,
  createTransfer,
  formatSize,
  manualPc,
  PROTOTYPE_SERVICE_TYPE,
  readTransfer,
  uploadTransfer,
} from './wirelessDrop';
import type { NearbyPc, Pc, SelectedFile } from './wirelessDrop';

const color = {
  background: '#0d1422',
  surface: '#151f34',
  raised: '#202d45',
  border: '#33435f',
  text: '#edf1ff',
  muted: '#b3c0d8',
  blue: '#a7b5fc',
  mint: '#a9f5d0',
  green: '#18352e',
  error: '#ffb6b3',
};

type Phase =
  | 'idle'
  | 'requesting'
  | 'waiting'
  | 'cancelling'
  | 'uploading'
  | 'done';

export default function App() {
  return (
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      <StatusBar barStyle="light-content" />
      <AppContent />
    </SafeAreaProvider>
  );
}

function AppContent() {
  const [devices, setDevices] = useState<NearbyPc[]>([]);
  const [scanning, setScanning] = useState(false);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [pc, setPc] = useState<Pc | null>(null);
  const [manual, setManual] = useState(false);
  const [address, setAddress] = useState('');
  const [file, setFile] = useState<SelectedFile | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [sent, setSent] = useState(0);
  const [savedName, setSavedName] = useState('');
  const [problem, setProblem] = useState('');
  const scanRunning = useRef(false);
  const cancelRequested = useRef(false);
  const activeId = useRef<string | null>(null);
  const busy = phase !== 'idle' && phase !== 'done';

  const scan = useCallback(async () => {
    if (!android || scanRunning.current) return;
    scanRunning.current = true;
    setScanning(true);
    setProblem('');
    try {
      const found = await android.scanDevices(PROTOTYPE_SERVICE_TYPE);
      setDevices(found.sort((a, b) => a.name.localeCompare(b.name)));
    } catch (error) {
      setProblem(message(error));
    } finally {
      scanRunning.current = false;
      setScanning(false);
    }
  }, []);

  useEffect(() => {
    scan();
  }, [scan]);

  useEffect(() => {
    const progress = DeviceEventEmitter.addListener(
      'WirelessDropUploadProgress',
      (update: { id: string; sent: number }) => {
        if (update.id === activeId.current) setSent(update.sent);
      },
    );
    return () => progress.remove();
  }, []);

  async function connect(device?: NearbyPc) {
    setConnecting(device?.name ?? 'manual');
    setProblem('');
    try {
      setPc(await connectTo(device ?? manualPc(address)));
      setManual(false);
    } catch (error) {
      setProblem(message(error));
    } finally {
      setConnecting(null);
    }
  }

  async function chooseFile() {
    if (!android) return;
    setProblem('');
    try {
      const selected = await android.pickFile();
      if (selected) {
        setFile(selected);
        setPhase('idle');
      }
    } catch (error) {
      setProblem(message(error));
    }
  }

  async function send() {
    if (!android || !pc || !file || busy) return;
    setProblem('');
    setSent(0);
    setPhase('requesting');
    cancelRequested.current = false;
    try {
      const model =
        Platform.constants && 'Model' in Platform.constants
          ? Platform.constants.Model
          : 'Android phone';
      let transfer = await createTransfer(pc, file, model || 'Android phone');
      activeId.current = transfer.id;
      setPhase('waiting');
      while (transfer.status === 'pending' && !cancelRequested.current) {
        await new Promise<void>(resolve => setTimeout(resolve, 750));
        if (!cancelRequested.current)
          transfer = await readTransfer(pc, transfer.id);
      }
      if (cancelRequested.current) {
        await readTransfer(pc, transfer.id, 'DELETE');
        setPhase('idle');
        return;
      }
      if (transfer.status !== 'accepted') {
        throw new Error(
          transfer.message ?? 'This transfer is no longer available.',
        );
      }
      setPhase('uploading');
      try {
        transfer = await uploadTransfer(android, pc, transfer.id, file);
      } catch (uploadError) {
        // A dropped response may occur after the PC has already saved the file.
        const status = await readTransfer(pc, transfer.id).catch(() => null);
        if (status?.status === 'complete') {
          transfer = status;
        } else {
          throw new Error(status?.message ?? message(uploadError));
        }
      }
      if (transfer.status !== 'complete') {
        throw new Error(
          transfer.message ?? 'The PC didn’t confirm that the file was saved.',
        );
      }
      setSavedName(transfer.savedName ?? file.name);
      setFile(null);
      setPhase('done');
    } catch (error) {
      const id = activeId.current;
      if (id) readTransfer(pc, id, 'DELETE').catch(() => {});
      setProblem(message(error));
      setPhase('idle');
    } finally {
      activeId.current = null;
    }
  }

  function disconnect() {
    setPc(null);
    setFile(null);
    setPhase('idle');
    setProblem('');
    scan();
  }

  const percent = file?.size
    ? Math.min(100, Math.floor((sent / file.size) * 100))
    : null;
  const transferLabel: Partial<Record<Phase, string>> = {
    requesting: 'Contacting the PC…',
    waiting: 'Waiting for approval',
    cancelling: 'Cancelling request…',
    uploading: 'Sending file…',
    done: 'File sent',
  };

  return (
    <SafeAreaView style={styles.screen}>
      <ScrollView
        contentContainerStyle={styles.scroll}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.content}>
          <View style={styles.header}>
            <View style={styles.brand}>
              <View style={styles.brandIcon}>
                <Laptop />
              </View>
              <Text style={styles.brandName}>WirelessDrop</Text>
            </View>
            <View style={styles.chip}>
              <View style={styles.dot} />
              <Text style={styles.chipText}>
                {pc ? 'Connected' : 'Local Wi-Fi'}
              </Text>
            </View>
          </View>

          <View style={styles.hero}>
            <Radar />
            <Text style={styles.eyebrow}>
              {pc ? 'PHONE TO PC' : 'NEARBY DEVICES'}
            </Text>
            <Text accessibilityRole="header" style={styles.title}>
              {pc ? 'Send a file' : 'Find your PC'}
            </Text>
            <Text style={styles.heroInfo}>
              {pc
                ? `Ready to send to ${pc.name}.`
                : 'Open WirelessDrop on a Windows PC on the same Wi-Fi.'}
            </Text>
          </View>

          {pc ? (
            <View style={styles.panel}>
              <View style={styles.panelHeading}>
                <View style={styles.flex}>
                  <Text style={styles.heading} numberOfLines={2}>
                    {pc.name}
                  </Text>
                  <Text style={styles.muted}>{pc.address}</Text>
                </View>
                <LinkButton
                  title="Disconnect"
                  onPress={disconnect}
                  disabled={busy}
                />
              </View>

              {file && (
                <View style={styles.fileRow}>
                  <View style={styles.flex}>
                    <Text style={styles.fileName} numberOfLines={2}>
                      {file.name}
                    </Text>
                    <Text style={styles.muted}>
                      {file.size === null
                        ? 'Unknown size'
                        : formatSize(file.size)}
                    </Text>
                  </View>
                  {!busy && <LinkButton title="Change" onPress={chooseFile} />}
                </View>
              )}

              {phase !== 'idle' && (
                <View
                  style={phase === 'done' ? styles.success : styles.status}
                  accessibilityLiveRegion="polite"
                >
                  <View style={styles.statusLine}>
                    {busy && (
                      <ActivityIndicator color={color.mint} size="small" />
                    )}
                    <Text style={styles.statusTitle}>
                      {transferLabel[phase]}
                    </Text>
                  </View>
                  {phase === 'waiting' && (
                    <Text style={styles.muted}>
                      Accept the request on your PC to start sending.
                    </Text>
                  )}
                  {phase === 'uploading' && (
                    <>
                      <Text style={styles.muted}>
                        {formatSize(sent)} sent
                        {percent === null ? '' : ` · ${percent}%`}
                      </Text>
                      {percent !== null && (
                        <View
                          accessibilityRole="progressbar"
                          accessibilityValue={{
                            min: 0,
                            max: 100,
                            now: percent,
                          }}
                          style={styles.track}
                        >
                          <View
                            style={[styles.fill, { width: `${percent}%` }]}
                          />
                        </View>
                      )}
                    </>
                  )}
                  {phase === 'done' && (
                    <Text style={styles.muted}>
                      {savedName} was saved on your PC.
                    </Text>
                  )}
                </View>
              )}

              {!busy && (
                <Action
                  title={file ? 'Request transfer' : 'Choose file or image'}
                  onPress={file ? send : chooseFile}
                />
              )}
              {phase === 'waiting' && (
                <LinkButton
                  title="Cancel request"
                  onPress={() => {
                    cancelRequested.current = true;
                    setPhase('cancelling');
                  }}
                />
              )}
            </View>
          ) : (
            <View style={styles.panel}>
              <View style={styles.panelHeading}>
                <Text style={[styles.heading, styles.flex]}>Nearby PCs</Text>
                <LinkButton
                  title="Refresh"
                  onPress={scan}
                  disabled={scanning || !!connecting || !android}
                />
              </View>
              {!android && (
                <Text style={styles.muted}>
                  Open WirelessDrop on Android to discover and send to a PC.
                </Text>
              )}
              {scanning && (
                <View
                  style={styles.statusLine}
                  accessibilityLiveRegion="polite"
                >
                  <ActivityIndicator color={color.blue} size="small" />
                  <Text style={styles.muted}>Looking on your Wi-Fi…</Text>
                </View>
              )}
              {android && !scanning && !devices.length && (
                <Text style={styles.muted}>
                  No PCs found. Refresh or enter the address shown on your PC.
                </Text>
              )}
              {devices.map(device => (
                <Pressable
                  key={device.name}
                  accessibilityRole="button"
                  accessibilityLabel={`Connect to ${device.name}`}
                  disabled={!!connecting}
                  onPress={() => connect(device)}
                  style={({ pressed }) => [
                    styles.deviceRow,
                    pressed && styles.pressed,
                  ]}
                >
                  <View style={styles.deviceIcon}>
                    <Laptop />
                  </View>
                  <Text
                    style={[styles.fileName, styles.flex]}
                    numberOfLines={2}
                  >
                    {device.name}
                  </Text>
                  {connecting === device.name ? (
                    <ActivityIndicator color={color.mint} size="small" />
                  ) : (
                    <Text style={styles.connect}>Connect</Text>
                  )}
                </Pressable>
              ))}
              {android && (
                <View style={styles.manual}>
                  <LinkButton
                    title={
                      manual ? 'Hide manual connection' : 'Enter PC address'
                    }
                    onPress={() => setManual(value => !value)}
                    disabled={!!connecting}
                  />
                  {manual && (
                    <>
                      <TextInput
                        accessibilityLabel="PC address"
                        value={address}
                        onChangeText={setAddress}
                        editable={!connecting}
                        autoCapitalize="none"
                        autoCorrect={false}
                        placeholder="192.168.137.1:8765"
                        placeholderTextColor={color.muted}
                        selectionColor={color.mint}
                        returnKeyType="go"
                        onSubmitEditing={() => {
                          if (!connecting) connect();
                        }}
                        style={styles.input}
                      />
                      <Action
                        title={
                          connecting === 'manual'
                            ? 'Connecting…'
                            : 'Connect to PC'
                        }
                        onPress={() => connect()}
                        disabled={!!connecting}
                      />
                    </>
                  )}
                </View>
              )}
            </View>
          )}

          {!!problem && (
            <Text accessibilityLiveRegion="polite" style={styles.error}>
              {problem}
            </Text>
          )}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

function message(error: unknown) {
  return error instanceof Error
    ? error.message
    : 'Something went wrong. Try again.';
}

function Laptop() {
  return (
    <View style={styles.laptop}>
      <View style={styles.laptopScreen} />
      <View style={styles.laptopBase} />
    </View>
  );
}

function Radar() {
  return (
    <View
      style={styles.radar}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <View style={styles.radarHorizontal} />
      <View style={styles.radarVertical} />
      {[150, 113, 76].map(size => (
        <View
          key={size}
          style={[
            styles.ring,
            { width: size, height: size, borderRadius: size / 2 },
          ]}
        />
      ))}
      <View style={styles.radarCenter}>
        <Laptop />
      </View>
      <View style={[styles.beacon, styles.beaconTop]} />
      <View style={[styles.beacon, styles.beaconSide]} />
    </View>
  );
}

type ButtonProps = { title: string; onPress: () => void; disabled?: boolean };

function LinkButton({ title, onPress, disabled }: ButtonProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [
        styles.link,
        pressed && styles.pressed,
        disabled && styles.disabled,
      ]}
    >
      <Text style={styles.linkText}>{title}</Text>
    </Pressable>
  );
}

function Action({ title, onPress, disabled }: ButtonProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [
        styles.action,
        pressed && styles.pressed,
        disabled && styles.disabled,
      ]}
    >
      <Text style={styles.actionText}>{title}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: color.background },
  scroll: {
    flexGrow: 1,
    paddingHorizontal: 18,
    paddingTop: 9,
    paddingBottom: 26,
  },
  content: { width: '100%', maxWidth: 570, alignSelf: 'center', gap: 14 },
  header: {
    minHeight: 48,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
  },
  brand: { flexDirection: 'row', gap: 9, alignItems: 'center' },
  brandName: {
    color: color.text,
    fontWeight: '700',
    fontSize: 21,
    letterSpacing: -0.6,
  },
  brandIcon: {
    width: 34,
    height: 34,
    borderRadius: 10,
    backgroundColor: color.raised,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 16,
    backgroundColor: color.green,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  chipText: { color: color.mint, fontSize: 12, fontWeight: '600' },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: color.mint },
  hero: {
    backgroundColor: color.surface,
    borderColor: color.border,
    borderWidth: 1,
    borderRadius: 24,
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingBottom: 23,
    paddingTop: 12,
  },
  radar: {
    height: 166,
    width: 166,
    alignItems: 'center',
    justifyContent: 'center',
  },
  radarHorizontal: {
    position: 'absolute',
    width: 150,
    height: 1,
    backgroundColor: '#34466a',
  },
  radarVertical: {
    position: 'absolute',
    width: 1,
    height: 150,
    backgroundColor: '#34466a',
  },
  ring: {
    position: 'absolute',
    borderWidth: 1,
    borderColor: '#384e75',
    backgroundColor: '#1a264336',
  },
  radarCenter: {
    width: 52,
    height: 52,
    borderRadius: 16,
    backgroundColor: '#253955',
    borderWidth: 1,
    borderColor: '#536a90',
    alignItems: 'center',
    justifyContent: 'center',
  },
  beacon: { width: 6, height: 6, borderRadius: 3, position: 'absolute' },
  beaconTop: { top: 5, left: 80, backgroundColor: '#899afa' },
  beaconSide: { top: 80, right: 5, backgroundColor: color.mint },
  laptop: { alignItems: 'center', gap: 3 },
  laptopScreen: {
    width: 20,
    height: 13,
    borderRadius: 3,
    borderWidth: 1.5,
    borderColor: color.mint,
  },
  laptopBase: {
    width: 26,
    height: 1.5,
    backgroundColor: color.mint,
    borderRadius: 1,
  },
  eyebrow: {
    color: color.blue,
    fontWeight: '700',
    fontSize: 11,
    letterSpacing: 1.5,
    marginBottom: 5,
  },
  title: {
    color: color.text,
    fontSize: 34,
    fontWeight: '700',
    letterSpacing: -1.2,
    textAlign: 'center',
  },
  heroInfo: {
    color: color.muted,
    fontSize: 14,
    marginTop: 7,
    textAlign: 'center',
    maxWidth: 290,
  },
  panel: {
    backgroundColor: color.surface,
    borderColor: color.border,
    borderWidth: 1,
    borderRadius: 20,
    paddingHorizontal: 15,
    paddingBottom: 13,
    paddingTop: 8,
    gap: 10,
  },
  panelHeading: {
    flexDirection: 'row',
    minHeight: 46,
    alignItems: 'center',
    gap: 8,
  },
  heading: { color: color.text, fontWeight: '700', fontSize: 19 },
  flex: { flex: 1 },
  muted: { color: color.muted, fontSize: 14 },
  deviceRow: {
    minHeight: 58,
    borderRadius: 12,
    backgroundColor: color.raised,
    flexDirection: 'row',
    alignItems: 'center',
    padding: 10,
    gap: 11,
  },
  deviceIcon: {
    width: 34,
    height: 34,
    borderRadius: 9,
    backgroundColor: '#293a56',
    justifyContent: 'center',
    alignItems: 'center',
  },
  connect: { color: color.mint, fontWeight: '700', fontSize: 13 },
  manual: {
    paddingTop: 4,
    borderTopColor: color.border,
    borderTopWidth: 1,
    gap: 7,
  },
  input: {
    minHeight: 48,
    color: color.text,
    backgroundColor: color.background,
    borderColor: color.border,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    fontSize: 16,
  },
  link: {
    minHeight: 44,
    justifyContent: 'center',
    alignSelf: 'flex-start',
    paddingHorizontal: 5,
  },
  linkText: { fontSize: 14, fontWeight: '600', color: color.blue },
  action: {
    minHeight: 49,
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: 11,
    backgroundColor: color.mint,
    padding: 10,
  },
  actionText: { color: '#10251c', fontWeight: '700', fontSize: 15 },
  pressed: { opacity: 0.72 },
  disabled: { opacity: 0.45 },
  fileRow: {
    backgroundColor: color.raised,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 7,
  },
  fileName: { color: color.text, fontSize: 15, fontWeight: '600' },
  status: { paddingVertical: 7, gap: 7 },
  success: {
    backgroundColor: color.green,
    padding: 11,
    borderRadius: 11,
    gap: 5,
  },
  statusLine: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  statusTitle: { color: color.mint, fontSize: 15, fontWeight: '700' },
  track: {
    height: 8,
    borderRadius: 4,
    overflow: 'hidden',
    backgroundColor: color.raised,
  },
  fill: { height: '100%', backgroundColor: color.mint },
  error: {
    color: color.error,
    backgroundColor: '#352530',
    borderRadius: 11,
    padding: 13,
    fontSize: 14,
  },
});
