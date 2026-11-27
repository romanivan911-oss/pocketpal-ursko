import React, {useContext} from 'react';
import {ScrollView, View} from 'react-native';
import {useNavigation} from '@react-navigation/native';
import {Button, Text} from 'react-native-paper';
import {SafeAreaView} from 'react-native-safe-area-context';

import {useTheme} from '../../hooks';
import {L10nContext} from '../../utils';

interface WhatsNewScreenProps {
  onClose?: () => void;
}

export const WhatsNewScreen: React.FC<WhatsNewScreenProps> = ({onClose}) => {
  const theme = useTheme();
  const navigation = useNavigation<any>();
  const l10n = useContext(L10nContext);
  const t = l10n.onboarding.whatsNew;
  return (
    <SafeAreaView
      style={{flex: 1, backgroundColor: theme.colors.surfaceVariant}}
      edges={['top', 'bottom']}>
      <ScrollView
        contentContainerStyle={{padding: theme.spacing.s, gap: theme.spacing.s}}>
        <Text style={theme.typography.titleL}>{t.title}</Text>
        {t.items.map(item => (
          <View key={item.heading} style={{gap: 4}}>
            <Text style={theme.typography.titleM}>{item.heading}</Text>
            <Text style={theme.typography.bodyM}>{item.body}</Text>
          </View>
        ))}
      </ScrollView>
      <View style={{padding: theme.spacing.s}}>
        <Button
          mode="contained"
          onPress={() => (onClose ? onClose() : navigation.goBack())}>
          {t.done}
        </Button>
      </View>
    </SafeAreaView>
  );
};
