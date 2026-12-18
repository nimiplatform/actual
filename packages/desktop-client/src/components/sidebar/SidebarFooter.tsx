import { useTranslation } from 'react-i18next';

import { Button } from '@actual-app/components/button';
import { SvgCog, SvgLightBulb } from '@actual-app/components/icons/v1';
import { styles } from '@actual-app/components/styles';
import { Text } from '@actual-app/components/text';
import { theme } from '@actual-app/components/theme';
import { radius, spacing } from '@actual-app/components/tokens';
import { View } from '@actual-app/components/view';

import { openNimiAssistant } from '../../nimi/session-state';
import { NavRow } from './NavRow';

export function SidebarFooter() {
  const { t } = useTranslation();

  return (
    <View
      style={{
        flexShrink: 0,
        borderTop: `1px solid ${theme.sidebarBorder}`,
        padding: spacing.sm,
        gap: 2,
      }}
    >
      <Button
        variant="bare"
        data-testid="sidebar-nimi-ai-button"
        onPress={() => openNimiAssistant('insights')}
        style={{
          display: 'flex',
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'flex-start',
          gap: spacing.sm,
          padding: spacing.sm,
          borderRadius: radius.sm,
          fontSize: 13,
          fontWeight: 500,
          color: theme.sidebarItemText,
          width: '100%',
        }}
      >
        <SvgLightBulb
          width={15}
          height={15}
          style={{ flexShrink: 0, color: theme.sidebarItemTextSubdued }}
        />
        <Text style={styles.ellipsisText}>Nimi AI &amp; Backup</Text>
      </Button>
      <NavRow title={t('Settings')} Icon={SvgCog} to="/settings" />
    </View>
  );
}
