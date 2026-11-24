<script lang="ts">
  import { getUiContext } from '../src/context.js';

  const ui = getUiContext();
</script>

<span data-testid="probe">{ui.t('kit.dialog.close')}|{ui.t('kit.confirm.cancel')}|{ui.errorMessage({ code: 'A' })}|{ui.errorMessage({ code: 'B' })}|{ui.errorMessage({ code: 'C' })}</span>
