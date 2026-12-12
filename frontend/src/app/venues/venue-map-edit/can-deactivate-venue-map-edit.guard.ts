import { CanDeactivateFn } from '@angular/router';
import { inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { TranslateService } from '@ngx-translate/core';
import { ConfirmationDialogService } from '../../shared';
import { VenueMapEditComponent } from './venue-map-edit.component';

export const canDeactivateVenueMapEdit: CanDeactivateFn<VenueMapEditComponent> = async (component) => {
  if (component.hasChanges && typeof component.hasChanges === 'function' ? component.hasChanges() : component.hasChanges) {
    const confirmationDialog = inject(ConfirmationDialogService);
    const translate = inject(TranslateService);
    const confirmed = await firstValueFrom(
      confirmationDialog.confirm({
        title: translate.instant('DIALOG.UNSAVED_TITLE'),
        message: translate.instant('DIALOG.UNSAVED_MSG'),
        confirmButtonText: translate.instant('DIALOG.LEAVE_PAGE'),
        cancelButtonText: translate.instant('DIALOG.STAY_ON_PAGE')
      })
    );
    return !!confirmed;
  }
  return true;
};
