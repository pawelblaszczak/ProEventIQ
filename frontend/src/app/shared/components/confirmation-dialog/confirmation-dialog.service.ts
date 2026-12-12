import { Injectable, inject } from '@angular/core';
import { MatDialog } from '@angular/material/dialog';
import { Observable } from 'rxjs';
import { TranslateService } from '@ngx-translate/core';
import { ConfirmationDialogComponent, ConfirmationDialogData } from './confirmation-dialog.component';

@Injectable({
  providedIn: 'root'
})
export class ConfirmationDialogService {
  private readonly dialog = inject(MatDialog);
  private readonly translate = inject(TranslateService);

  /**
   * Opens a confirmation dialog with the provided data
   * @param data Configuration for the dialog
   * @returns Observable<boolean> - true if confirmed, false if cancelled
   */
  confirm(data: ConfirmationDialogData): Observable<boolean> {
    const dialogRef = this.dialog.open(ConfirmationDialogComponent, {
      width: '500px',
      maxWidth: '90vw',
      data: data,
      disableClose: true,
      panelClass: 'confirmation-dialog-panel'
    });

    return dialogRef.afterClosed();
  }

  /**
   * Quick method for delete confirmations
   * @param itemName Name of the item being deleted
   * @param itemType Type of item (e.g., 'venue', 'user', 'event')
   * @returns Observable<boolean>
   */
  confirmDelete(itemName: string, itemType: string = 'item'): Observable<boolean> {
    const typeKey = `DIALOG.DELETE.${itemType.toUpperCase()}`;
    const title = this.translate.instant(typeKey);
    const resolvedTitle = title === typeKey ? this.translate.instant('DIALOG.DELETE.ITEM') : title;
    const data: ConfirmationDialogData = {
      title: resolvedTitle,
      message: this.translate.instant('DIALOG.DELETE_MESSAGE', { name: itemName }),
      confirmButtonText: resolvedTitle,
      cancelButtonText: this.translate.instant('BUTTON.CANCEL'),
      confirmButtonColor: 'warn',
      icon: 'delete_forever'
    };

    return this.confirm(data);
  }

  /**
   * Quick method for general confirmations
   * @param title Dialog title
   * @param message Dialog message
   * @param confirmText Confirm button text
   * @returns Observable<boolean>
   */
  confirmAction(title: string, message: string, confirmText: string = this.translate.instant('BUTTON.CONFIRM')): Observable<boolean> {
    const data: ConfirmationDialogData = {
      title,
      message,
      confirmButtonText: confirmText,
      cancelButtonText: this.translate.instant('BUTTON.CANCEL'),
      confirmButtonColor: 'primary',
      icon: 'help_outline'
    };

    return this.confirm(data);
  }
}
