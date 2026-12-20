// The notification switch for a host or one of its sessions. When push cannot
// work on this phone, tapping it says why instead.
import { Alert, Linking, Pressable, Text } from 'react-native';
import { pushNotifications, usePush } from '../notifications';
import { isHostMuted, isSessionMuted } from '../pushPrefs.ts';
import { colors, common } from '../ui';

export function NotifyButton(props: { hostId: string; sessionId?: string }) {
  const { prefs, status } = usePush();
  const hostMuted = isHostMuted(prefs, props.hostId);
  const muted = props.sessionId === undefined ? hostMuted : hostMuted || isSessionMuted(prefs, props.hostId, props.sessionId);
  const subject = props.sessionId === undefined ? 'this computer' : 'this session';

  let label: string;
  let onPress: () => void;
  switch (status.status) {
    case 'starting':
      label = 'Alerts…';
      onPress = () => {};
      break;
    case 'denied':
      label = 'Alerts off';
      onPress = () =>
        Alert.alert('Notifications are off', 'Allow notifications for Sotdae in the system settings to hear when an agent needs you.', [
          { text: 'Not now', style: 'cancel' },
          { text: 'Settings', onPress: () => void Linking.openSettings() },
        ]);
      break;
    case 'unavailable':
      label = 'Alerts off';
      onPress = () => Alert.alert('Notifications are unavailable', status.reason);
      break;
    case 'on':
      label = muted ? 'Muted' : 'Alerts on';
      onPress = () => {
        if (props.sessionId === undefined) pushNotifications.setHostMuted(props.hostId, !hostMuted);
        else if (hostMuted) Alert.alert('This computer is muted', 'Unmute it on its session list to get alerts for its sessions.');
        else pushNotifications.setSessionMuted(props.hostId, props.sessionId, !muted);
      };
      break;
  }

  return (
    <Pressable
      onPress={onPress}
      hitSlop={8}
      accessibilityRole="switch"
      accessibilityState={{ checked: status.status === 'on' && !muted, disabled: status.status === 'starting' }}
      accessibilityLabel={`Notifications for ${subject}`}
    >
      <Text style={[common.headerAction, { fontSize: 14, color: status.status === 'on' && !muted ? colors.accent : colors.muted }]}>{label}</Text>
    </Pressable>
  );
}
