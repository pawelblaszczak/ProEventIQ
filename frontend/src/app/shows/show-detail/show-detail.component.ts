import { Component, signal, inject, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { MaterialModule } from '../../material.module';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { RouterModule, Router, ActivatedRoute } from '@angular/router';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { ProEventIQService } from '../../api/api/pro-event-iq.service';
import { Show } from '../../api/model/show';
import { ConfirmationDialogService } from '../../shared';

@Component({
  selector: 'app-show-detail',
  standalone: true,
  imports: [CommonModule, MaterialModule, MatProgressSpinnerModule, RouterModule, TranslateModule],
  templateUrl: './show-detail.component.html',
  styleUrl: './show-detail.component.scss'
})
export class ShowDetailComponent implements OnInit {
  private readonly apiService = inject(ProEventIQService);
  private readonly translate = inject(TranslateService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly confirmationDialog = inject(ConfirmationDialogService);
  
  show = signal<Show | null>(null);
  isLoading = signal(false);
  error = signal<string | null>(null);

  ngOnInit() {
    const showId = this.route.snapshot.paramMap.get('id');
    if (showId) {
      this.loadShow(Number(showId));
    }
  }

  private loadShow(showId: number) {
    this.isLoading.set(true);
    this.error.set(null);
    
    this.apiService.getShowById(showId).subscribe({
      next: (show: Show) => {
        this.show.set(show);
        this.isLoading.set(false);
      },
      error: (error: any) => {
        console.error('Error loading show:', error);
        this.error.set(this.translate.instant('MESSAGES.LOAD_SHOW_FAILED'));
        this.isLoading.set(false);
      }
    });
  }

  editShow(): void {
    const show = this.show();
    if (show?.showId) {
      this.router.navigate(['/shows', show.showId, 'edit']);
    }
  }

  goBack(): void {
    this.router.navigate(['/shows']);
  }

  onDelete(): void {
    const show = this.show();
    if (!show || typeof show.showId !== 'string') return;

    this.confirmationDialog.confirmDelete(show.name || this.translate.instant('DIALOG.THIS_SHOW'), 'show')
      .subscribe(confirmed => {
        if (confirmed) {
          this.isLoading.set(true);
          this.apiService.deleteShow(show.showId!).subscribe({
            next: () => {
              this.router.navigate(['/shows']);
            },
            error: err => {
              let errorMessage = this.translate.instant('MESSAGES.DELETE_SHOW_FAILED');
              if (err?.error?.message) {
                errorMessage += ' ' + err.error.message;
              } else if (typeof err?.error === 'string') {
                errorMessage += ' ' + err.error;
              }
              this.error.set(errorMessage);
              this.isLoading.set(false);
            }
          });
        }
      });
  }
}
