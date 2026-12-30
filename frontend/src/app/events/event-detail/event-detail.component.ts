import { ChangeDetectionStrategy, Component, computed, inject, signal, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { MatCardModule } from '@angular/material/card';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatDividerModule } from '@angular/material/divider';
import { MatChipsModule } from '@angular/material/chips';
import { MatTableModule } from '@angular/material/table';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatDialog } from '@angular/material/dialog';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatPaginatorModule, PageEvent } from '@angular/material/paginator';
import { Event as ApiEvent } from '../../api/model/event';
import { Show } from '../../api/model/show';
import { Venue } from '../../api/model/venue';
import { ProEventIQService } from '../../api/api/pro-event-iq.service';
import { ConfirmationDialogService, ColorService, TicketDescriptionClipboardService } from '../../shared';
import { Participant } from '../../api/model/participant';
import { Reservation } from '../../api/model/reservation';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { forkJoin } from 'rxjs';
import { VenueMapEditComponent } from '../../venues/venue-map-edit/venue-map-edit.component';
import { EventService } from '../event.service';
import { ColorPickerDialogComponent } from './color-picker-dialog/color-picker-dialog.component';
import { ReportGenerationDialogComponent } from './report-generation-dialog/report-generation-dialog.component';

@Component({
  selector: 'app-event-detail',
  standalone: true,
  imports: [
    CommonModule, 
    MatCardModule, 
    MatButtonModule, 
    MatIconModule, 
    MatProgressSpinnerModule,
    MatDividerModule,
    MatChipsModule,
  MatTooltipModule,
    RouterModule,
    MatTableModule,
    MatPaginatorModule,
    MatFormFieldModule,
    MatInputModule,
    FormsModule,
    VenueMapEditComponent,
    TranslateModule
  ],
  templateUrl: './event-detail.component.html',
  styleUrls: ['./event-detail.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class EventDetailComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly eventApi = inject(ProEventIQService);
  private readonly confirmationDialog = inject(ConfirmationDialogService);
  private readonly eventService = inject(EventService);
  private readonly dialog = inject(MatDialog);
  private readonly colorService = inject(ColorService);
  private readonly sanitizer = inject(DomSanitizer);
  public readonly translate = inject(TranslateService);
  public readonly ticketDescriptionClipboard = inject(TicketDescriptionClipboardService);

  private readonly eventId = signal<number | null>(null);
  public event = signal<ApiEvent | null>(null);
  public venue = signal<Venue | null>(null);
  public showThumbnail = signal<string | null>(null);
  public loading = signal(true);
  public error = signal<string | null>(null);
  public participants = signal<Participant[]>([]);
  public participantPageIndex = signal(0);
  public participantPageSize = signal(10);
  public participantFilter = signal('');
  // The row being created (id -1) always stays visible
  public allocationErrorsOnly = signal(false);
  public hasAllocationErrors = computed(() =>
    this.participants().some(p => p.participantId !== -1 && !this.isFullyAllocated(p))
  );
  // Filter stays inactive once no allocation errors remain
  public allocationErrorsFilterActive = computed(() => this.allocationErrorsOnly() && this.hasAllocationErrors());
  public filteredParticipants = computed(() => {
    const term = this.participantFilter().trim().toLowerCase();
    const errorsOnly = this.allocationErrorsFilterActive();
    if (!term && !errorsOnly) return this.participants();
    return this.participants().filter(p =>
      p.participantId === -1 ||
      ((!term ||
        (p.name ?? '').toLowerCase().includes(term) ||
        (p.address ?? '').toLowerCase().includes(term)) &&
        (!errorsOnly || !this.isFullyAllocated(p)))
    );
  });
  public paginatedParticipants = computed(() => {
    const start = this.participantPageIndex() * this.participantPageSize();
    return this.filteredParticipants().slice(start, start + this.participantPageSize());
  });
  public reservations = signal<Reservation[]>([]);
  public editingParticipant = signal<string | null>(null);
  public showTicketDescription = signal(false);
  public highlightedParticipant = signal<number | null>(null);

  public onParticipantFilterChange(value: string): void {
    this.participantFilter.set(value ?? '');
    this.participantPageIndex.set(0);
  }

  public toggleAllocationErrorsOnly(): void {
    this.allocationErrorsOnly.update(v => !v);
    this.participantPageIndex.set(0);
  }

  public onParticipantsPage(event: PageEvent): void {
    this.participantPageIndex.set(event.pageIndex);
    this.participantPageSize.set(event.pageSize);
  }

  /** Returns the sum of numberOfTickets for all participants */
  public getTotalTickets(): number {
    const list = this.participants();
    return Array.isArray(list) ? list.reduce((sum, p) => sum + (p.allTicketCount || 0), 0) : 0;
  }

  /** Sanitizes HTML content for safe display */
  public getSafeHtml(html: string | null | undefined): SafeHtml {
    if (!html) return this.sanitizer.sanitize(1, '') || '';
    return this.sanitizer.bypassSecurityTrustHtml(html);
  }

  /** Copies the current event's ticket description (HTML) to the shared clipboard */
  public onCopyTicketDescription(): void {
    const html = this.event()?.ticketDescription;
    if (html) {
      this.ticketDescriptionClipboard.copy(html);
    }
  }

  /** Returns how many seats are currently allocated for a participant (based on reservations) */
  public getAllocatedSeats(participantId?: number | null): number {
    if (participantId == null) return 0;
    const res = this.reservations();
    if (!Array.isArray(res) || res.length === 0) return 0;
    return res.filter(r => r.participantId === participantId && r.seatId != null).length;
  }

  /** Returns true when participant has all requested tickets allocated */
  public isFullyAllocated(participant: Participant | null | undefined): boolean {
    if (!participant) return true;
    const requested = participant.allTicketCount ?? 0;
    const allocated = this.getAllocatedSeats(participant.participantId ?? null);
    // Fully allocated only when allocated equals requested
    if (requested === 0) return allocated === 0;
    return allocated === requested;
  }

  /** Returns a user-facing hint about allocation status for tooltip */
  public getAllocationHint(participant: Participant | null | undefined): string {
    if (!participant) return this.translate.instant('EVENTS.DETAIL.PARTICIPANTS.NO_ALLOCATION_INFO');
    
    const requested = participant.allTicketCount ?? 0;
    const allocated = this.getAllocatedSeats(participant.participantId ?? null);
    if (requested === 0) {
      if (allocated === 0) return this.translate.instant('EVENTS.DETAIL.PARTICIPANTS.ALLOCATION_HINT_NONE');
      return this.translate.instant('EVENTS.DETAIL.PARTICIPANTS.ALLOCATION_HINT_UNEXPECTED', { allocated });
    }
    if (allocated === 0) return this.translate.instant('EVENTS.DETAIL.PARTICIPANTS.NO_SEATS_ALLOCATED_WITH_REQUEST', { allocated, requested });
    if (allocated < requested) return this.translate.instant('EVENTS.DETAIL.PARTICIPANTS.ALLOCATION_HINT_PARTIAL', { allocated, requested });
    if (allocated > requested) {
      const diff = allocated - requested;
      return this.translate.instant('EVENTS.DETAIL.PARTICIPANTS.ALLOCATION_HINT_OVER', { allocated, requested, diff });
    }
    return this.translate.instant('EVENTS.DETAIL.PARTICIPANTS.ALLOCATION_HINT_FULL', { allocated, requested });
  }

  public toggleHighlight(participantId?: number) {
    if (participantId == null) return;
    this.highlightedParticipant.update(current => current === participantId ? null : participantId);
  }

  /** Returns the seat status text in format: "reserved/total (percentage%)" */
  public getSeatStatusText(): string {
    const event = this.event();
    const venue = this.venue();
    const totalSeats = event?.venueNumberOfSeats ?? venue?.numberOfSeats ?? 0;
    
    if (totalSeats === 0) return '0/0 (0%)';
    
    const reserved = this.getTotalTickets();
    return this.eventService.getSeatStatusText(reserved, totalSeats);
  }

  /** Returns a color string for the seat status based on reserved percentage */
  public getSeatStatusColor(): string {
    const event = this.event();
    const venue = this.venue();
    const totalSeats = event?.venueNumberOfSeats ?? venue?.numberOfSeats ?? 0;
    
    if (totalSeats === 0) return 'hsl(0, 90%, 40%)';
    
    const reserved = this.getTotalTickets();
    return this.eventService.getSeatStatusColor(reserved, totalSeats);
  }

  /** Returns true when total requested tickets exceed venue capacity */
  public isTotalOverbooked(): boolean {
    const event = this.event();
    const venue = this.venue();
    const totalSeats = event?.venueNumberOfSeats ?? venue?.numberOfSeats ?? 0;
    
    if (totalSeats === 0) return false;
    return this.getTotalTickets() > totalSeats;
  }

  /** Tooltip/hint for total tickets vs venue capacity */
  public getTotalAllocationHint(): string {
    const event = this.event();
    const venue = this.venue();
    const totalTickets = this.getTotalTickets();
    const totalSeats = event?.venueNumberOfSeats ?? venue?.numberOfSeats ?? 0;
    
    if (totalSeats === 0) return this.translate.instant('EVENTS.DETAIL.ALLOCATION.TOTAL_UNKNOWN', { totalTickets });
    
    const pct = Math.round((totalTickets / totalSeats) * 100);
    if (totalTickets > totalSeats) {
      const diff = totalTickets - totalSeats;
      return this.translate.instant('EVENTS.DETAIL.ALLOCATION.TOTAL_OVER', { totalTickets, totalSeats, pct, diff });
    }
    return this.translate.instant('EVENTS.DETAIL.ALLOCATION.TOTAL_OK', { totalTickets, totalSeats, pct });
  }

  ngOnInit() {
    this.route.paramMap.subscribe(params => {
      const idParam = params.get('id');
      const id = idParam ? Number(idParam) : null;

      this.eventId.set(id); // Or .next(id), depending on what eventId is

      if (id !== null && !isNaN(id)) {
        this.loadEvent(id);
        this.loadParticipants(id);
  this.loadReservations(id);
      }
    });
  }

  private loadEvent(eventId: number) {
    this.loading.set(true);
    this.error.set(null);

    // Try to load from API first, fallback to mock data if it fails
    this.eventApi.getEventById(eventId).subscribe({
      next: (event: ApiEvent) => {
        this.event.set(event);
        // Load venue data if venueId is available
        if (event.venueId) {
          this.loadVenue(event.venueId);
        } else {
          this.loading.set(false);
        }
        // If the event references a show, try to load its thumbnail for the header
        if (event.showId) {
          this.eventApi.getShowById(event.showId).subscribe({
            next: (show: Show) => {
              if (show && show.thumbnail) {
                // Some shows are stored without a content type; the browser sniffs the actual format
                this.showThumbnail.set(`data:${show.thumbnailContentType || 'image/jpeg'};base64,${show.thumbnail}`);
              } else {
                this.showThumbnail.set(null);
              }
            },
            error: (err) => {
              console.error('Error loading show for thumbnail:', err);
              this.showThumbnail.set(null);
            }
          });
        } else {
          this.showThumbnail.set(null);
        }
      },
      error: (error: any) => {
        console.error('Error loading event from API:', error);
        console.log('Falling back to mock data');
      }
    });
  }

  private loadVenue(venueId: number) {
    this.eventApi.getVenue(venueId).subscribe({
      next: (venue: Venue) => {
        this.venue.set(venue);
        this.loading.set(false);
      },
      error: (error: any) => {
        console.error('Error loading venue data:', error);
        // Don't set error for venue loading failure, just continue without venue map
        this.loading.set(false);
      }
    });
  }

  private loadParticipants(eventId: number, participantToReveal?: Participant) {
    this.eventApi.eventsEventIdParticipantsGet(eventId).subscribe({
      next: (participants) => {
        const sortedParticipants = [...participants].sort((a, b) =>
          (a.name ?? '').localeCompare(b.name ?? '', undefined, { sensitivity: 'base', numeric: true })
        );
        this.participants.set(sortedParticipants);

        if (participantToReveal) {
          this.participantFilter.set('');
          this.allocationErrorsOnly.set(false);
          const participantIndex = sortedParticipants.findIndex(currentParticipant =>
            participantToReveal.participantId !== -1
              ? currentParticipant.participantId === participantToReveal.participantId
              : currentParticipant.name === participantToReveal.name &&
                (currentParticipant.address === participantToReveal.address ||
                  (!currentParticipant.address && !participantToReveal.address))
          );

          if (participantIndex >= 0) {
            this.participantPageIndex.set(Math.floor(participantIndex / this.participantPageSize()));
          }
        }

        this.ensureParticipantPageInRange();
      },
      error: (err) => {
        console.error('Error loading participants:', err);
        this.participants.set([]);
        this.participantPageIndex.set(0);
      }
    });
  }

  private ensureParticipantPageInRange(): void {
    const pageCount = Math.ceil(this.filteredParticipants().length / this.participantPageSize());
    this.participantPageIndex.update(index => Math.max(0, Math.min(index, pageCount - 1)));
  }

  private loadReservations(eventId: number) {
    forkJoin({
      reservations: this.eventApi.getReservation(eventId),
      seatBlocks: this.eventApi.getSeatBlock(eventId)
    }).subscribe({
      next: ({ reservations, seatBlocks }) => {
        const blockedReservations: Reservation[] = (seatBlocks || []).map(sb => ({
          id: sb.id,
          eventId: sb.eventId,
          seatId: sb.seatId,
          participantId: -1 // BLOCKED_PARTICIPANT_ID
        }));

        const allReservations = [...(reservations || []), ...blockedReservations];
        this.reservations.set(allReservations);
      },
      error: (err) => {
        console.error('Error loading reservations or blocks:', err);
        this.reservations.set([]);
      }
    });
  }

  public onDeleteParticipant(participantId: number) {
    const eventId = this.eventId();
    if (!eventId) return;
    this.confirmationDialog.confirm({
      title: this.translate.instant('DIALOG.DELETE.PARTICIPANT'),
      message: this.translate.instant('DIALOG.DELETE_PARTICIPANT_MSG'),
      confirmButtonText: this.translate.instant('BUTTON.DELETE'),
      cancelButtonText: this.translate.instant('BUTTON.CANCEL'),
      confirmButtonColor: 'warn',
      icon: 'delete_forever'
    }).subscribe(confirmed => {
      if (confirmed) {
        this.eventApi.eventsEventIdParticipantsParticipantIdDelete(eventId, participantId).subscribe({
          next: () => this.loadParticipants(eventId),
          error: (err) => console.error('Error deleting participant:', err)
        });
      }
    });
  }

  public onGenerateReport(participantId: number) {
    const eventId = this.eventId();
    if (!eventId) return;

    const dialogRef = this.dialog.open(ReportGenerationDialogComponent, {
      width: '460px',
      data: { defaultScale: 1.0 }
    });

    dialogRef.afterClosed().subscribe(result => {
      if (!result) {
        return;
      }

      const selectedFontScale = result.fontScale ?? undefined;
      const selectedSeatColumns = result.seatColumns;
      const selectedMaxRows = result.maxRowsPerColumn ?? undefined;

      console.log('Generating ticket for participant:', participantId, 'fontScale:', selectedFontScale ?? 'auto', 'seatColumns:', selectedSeatColumns, 'maxRowsPerColumn:', selectedMaxRows ?? 'no limit');

      this.eventApi.eventsEventIdParticipantsParticipantIdTicketGet(eventId, participantId, selectedFontScale, selectedSeatColumns, selectedMaxRows, 'response').subscribe({
      next: (response: any) => {
        // Extract filename from Content-Disposition header
        const filename = this.getFilenameFromContentDisposition(response) || `participant_ticket_${participantId}.pdf`;
        
        // Create a blob URL and trigger download
        const blob = new Blob([response.body], { type: 'application/pdf' });
        const url = window.URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        window.URL.revokeObjectURL(url);
      },
      error: (err) => {
        console.error('Error generating participant ticket:', err);
        // Enhanced error handling with user-friendly messages
        let errorMessage = this.translate.instant('MESSAGES.TICKET_FAILED') + ' ';
        
        if (err.status === 404) {
          errorMessage += this.translate.instant('MESSAGES.TICKET_NOT_FOUND');
        } else if (err.status === 500) {
          errorMessage += this.translate.instant('MESSAGES.SERVER_ERROR');
        } else if (err.error && typeof err.error === 'string') {
          errorMessage += err.error;
        } else {
          errorMessage += this.translate.instant('MESSAGES.TRY_AGAIN_OR_SUPPORT');
        }
        
        // Here you can add a snackbar notification or alert
        // For now, we'll use console error and could add a toast notification
        console.error('User-friendly error:', errorMessage);
        alert(errorMessage); // Temporary - should be replaced with proper UI notification
      }
    });
    });
  }

  public onGenerateMap(participantId: number) {
    const eventId = this.eventId();
    if (!eventId) return;

    console.log('Generating map for participant:', participantId);

    this.eventApi.eventsEventIdParticipantsParticipantIdMapGet(eventId, participantId, 'response').subscribe({
      next: (response: any) => {
        // Extract filename from Content-Disposition header
        const filename = this.getFilenameFromContentDisposition(response) || `participant_map_${participantId}.pdf`;
        
        // Create a blob URL and trigger download
        const blob = new Blob([response.body], { type: 'application/pdf' });
        const url = window.URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        window.URL.revokeObjectURL(url);
      },
      error: (err) => {
        console.error('Error generating participant map:', err);
        let errorMessage = this.translate.instant('MESSAGES.MAP_FAILED') + ' ';
        if (err.status === 404) {
          errorMessage += this.translate.instant('MESSAGES.MAP_NOT_FOUND');
        } else if (err.status === 501) {
          errorMessage += this.translate.instant('MESSAGES.MAP_NOT_IMPLEMENTED');
        } else if (err.error && typeof err.error === 'string') {
          errorMessage += err.error;
        } else {
          errorMessage += this.translate.instant('MESSAGES.TRY_AGAIN_OR_SUPPORT');
        }
        alert(errorMessage);
      }
    });
  }

  public onGenerateAllReports() {
    const eventId = this.eventId();
    if (!eventId) return;

    const participantCount = this.participants().length;
    if (participantCount === 0) {
      alert(this.translate.instant('MESSAGES.NO_PARTICIPANTS'));
      return;
    }

    // Show loading state or disable button
    console.log('Generating ZIP file with all participant tickets for event:', eventId);

    this.eventApi.eventsEventIdParticipantsTicketsZipGet(eventId, 'response').subscribe({
      next: (response: any) => {
        // Extract filename from Content-Disposition header
        const filename = this.getFilenameFromContentDisposition(response) || `participant_tickets_event_${eventId}.zip`;
        
        // Create a blob URL and trigger download
        const blob = new Blob([response.body], { type: 'application/zip' });
        const url = window.URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        window.URL.revokeObjectURL(url);
        
        console.log(`Successfully downloaded ZIP file with ${participantCount} participant tickets`);
      },
      error: (err) => {
        console.error('Error generating ZIP file with participant tickets:', err);
        // Enhanced error handling with user-friendly messages
        let errorMessage = this.translate.instant('MESSAGES.ZIP_FAILED') + ' ';
        
        if (err.status === 404) {
          errorMessage += this.translate.instant('MESSAGES.ZIP_NOT_FOUND');
        } else if (err.status === 500) {
          errorMessage += this.translate.instant('MESSAGES.SERVER_ERROR');
        } else if (err.error && typeof err.error === 'string') {
          errorMessage += err.error;
        } else {
          errorMessage += this.translate.instant('MESSAGES.TRY_AGAIN_OR_SUPPORT');
        }
        
        // Here you can add a snackbar notification or alert
        // For now, we'll use console error and could add a toast notification
        console.error('User-friendly error:', errorMessage);
        alert(errorMessage); // Temporary - should be replaced with proper UI notification
      }
    });
  }

  private generateRandomColor(): string {
    return this.colorService.generateRandomColor();
  }

  public getAvailableColors(): string[] {
    return this.colorService.getAvailableColors();
  }

  public getContrastColor(hexColor: string | undefined): string {
    return this.colorService.getContrastColor(hexColor);
  }

  public openColorPicker(participant: Participant): void {
    const dialogRef = this.dialog.open(ColorPickerDialogComponent, {
      width: '450px',
      data: {
        currentColor: participant.seatColor,
        title: `Choose Seat Color for ${participant.name || 'Participant'}`
      }
    });

    dialogRef.afterClosed().subscribe(selectedColor => {
      if (selectedColor) {
        participant.seatColor = selectedColor;
        // Trigger change detection by updating the participants signal with a new array
        const currentParticipants = this.participants();
        this.participants.set([...currentParticipants]);
      }
    });
  }

  public onAddParticipant() {
    const currentParticipants = this.participants();
    const newParticipant: Participant = {
      participantId: -1,
      eventId: this.eventId() || 0,
      name: '',
      address: '',
      seatColor: this.colorService.getUnusedColor(currentParticipants.map(p => p.seatColor)),
      childrenTicketCount: 0,
      guardianTicketCount: 1,
      allTicketCount: 1
    };
    this.participants.set([...currentParticipants, newParticipant]);
    this.participantFilter.set('');
    this.allocationErrorsOnly.set(false);
    this.participantPageIndex.set(Math.floor(currentParticipants.length / this.participantPageSize()));
    this.editingParticipant.set('new');
  }

  public onEditParticipant(participantId: string) {
    this.editingParticipant.set(participantId);
  }

  public onSaveParticipant(participant: Participant) {
    const eventId = this.eventId();
    if (!eventId || !participant.name.trim()) return;

    if (participant.participantId === -1) {
      // Create new participant
      const participantInput = {
        name: participant.name,
        address: participant.address || undefined,
        seatColor: participant.seatColor || undefined,
        childrenTicketCount: participant.childrenTicketCount,
        guardianTicketCount: participant.guardianTicketCount
      };
      this.eventApi.eventsEventIdParticipantsPost(eventId, participantInput).subscribe({
        next: () => {
          this.editingParticipant.set(null);
          this.loadParticipants(eventId, participant);
        },
        error: (err) => console.error('Error creating participant:', err)
      });
    } else {
      // Update existing participant
      const participantInput = {
        name: participant.name,
        address: participant.address || undefined,
        seatColor: participant.seatColor || undefined,
        childrenTicketCount: participant.childrenTicketCount,
        guardianTicketCount: participant.guardianTicketCount
      };
      this.eventApi.eventsEventIdParticipantsParticipantIdPut(eventId, participant.participantId, participantInput).subscribe({
        next: () => {
          this.editingParticipant.set(null);
          this.loadParticipants(eventId, participant);
        },
        error: (err) => console.error('Error updating participant:', err)
      });
    }
  }

  public onCancelEdit() {
    this.editingParticipant.set(null);
    const eventId = this.eventId();
    if (eventId) {
      this.loadParticipants(eventId); // Reload to remove the 'new' participant or revert changes
    }
  }

  formatDateTime(dateTime: string | undefined): string {
    if (!dateTime) return 'TBD';
    const date = new Date(dateTime);
    const locale = this.translate?.currentLang || 'en';
    return date.toLocaleDateString(locale, {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  }

  formatDate(dateTime: string | undefined): string {
    if (!dateTime) return 'TBD';
    const date = new Date(dateTime);
    const locale = this.translate?.currentLang || 'en';
    return date.toLocaleDateString(locale, {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
      year: 'numeric'
    });
  }

  formatTime(dateTime: string | undefined): string {
    if (!dateTime) return 'TBD';
    const date = new Date(dateTime);
    const locale = this.translate?.currentLang || 'en';
    return date.toLocaleTimeString(locale, {
      hour: '2-digit',
      minute: '2-digit'
    });
  }

  /**
   * Returns a stable status key for the event.
   * Possible values: 'upcoming' | 'today' | 'past' | 'unknown'
   */
  getEventStatus(): string {
    const event = this.event();
    if (!event?.dateTime) return 'unknown';

    const eventDate = new Date(event.dateTime);
    const now = new Date();

    // Normalize dates to ignore time when comparing for 'today'
    const eventDateOnly = new Date(eventDate.getFullYear(), eventDate.getMonth(), eventDate.getDate());
    const nowDateOnly = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    if (eventDateOnly > nowDateOnly) {
      return 'upcoming';
    } else if (eventDateOnly.getTime() === nowDateOnly.getTime()) {
      return 'today';
    } else {
      return 'past';
    }
  }

  /** Returns a translated, user-facing label for the event status */
  getEventStatusLabel(status?: string): string {
    const key = status || this.getEventStatus();
    switch (key) {
      case 'today':
        return this.translate.instant('EVENTS.DETAIL.STATUS.TODAY') || 'Today';
      case 'upcoming':
        return this.translate.instant('EVENTS.DETAIL.STATUS.UPCOMING') || 'Upcoming';
      case 'past':
        return this.translate.instant('EVENTS.DETAIL.STATUS.PAST') || 'Past';
      default:
        return this.translate.instant('EVENTS.DETAIL.STATUS.UNKNOWN') || 'Unknown';
    }
  }

  getStatusColor(): string {
    const status = this.getEventStatus();
    switch (status) {
      case 'today': return 'accent';
      case 'upcoming': return 'primary';
      case 'past': return 'warn';
      default: return '';
    }
  }

  onDelete(): void {
    const event = this.event();
    if (!event) return;

    this.confirmationDialog.confirm({
      title: this.translate.instant('DIALOG.DELETE.EVENT'),
      message: this.translate.instant('DIALOG.DELETE_EVENT_MSG', { show: event.showName, venue: event.venueName }),
      confirmButtonText: this.translate.instant('BUTTON.DELETE'),
      cancelButtonText: this.translate.instant('BUTTON.CANCEL'),
      confirmButtonColor: 'warn',
      icon: 'delete_forever'
    }).subscribe(confirmed => {
      if (confirmed && event.eventId) {
        this.deleteEvent(event.eventId);
      }
    });
  }

  private deleteEvent(eventId: number): void {
    this.loading.set(true);
    
    this.eventApi.deleteEvent(eventId).subscribe({
      next: () => {
        this.router.navigate(['/events']);
      },
      error: (error: any) => {
        console.error('Error deleting event:', error);
        this.error.set(this.translate.instant('MESSAGES.DELETE_EVENT_FAILED'));
        this.loading.set(false);
      }
    });
  }

  navigateToShow(): void {
    const showId = this.event()?.showId;
    if (showId) {
      this.router.navigate(['/shows', showId]);
    }
  }

  navigateToVenue(): void {
    const venueId = this.event()?.venueId;
    if (venueId) {
      this.router.navigate(['/venues', venueId]);
    }
  }

  /**
   * Extracts filename from Content-Disposition header in HTTP response
   * @param response HTTP response with headers
   * @returns extracted filename or null if not found
   */
  private getFilenameFromContentDisposition(response: any): string | null {
    // Debug: log the response object
    console.debug('getFilenameFromContentDisposition: response', response);
    const contentDisposition = response.headers?.get?.('content-disposition') || 
                              response.headers?.get?.('Content-Disposition');
    // Debug: log the extracted header
    console.debug('Content-Disposition header:', contentDisposition);
    
    if (!contentDisposition) {
      console.warn('No Content-Disposition header found');
      return null;
    }

    // Parse Content-Disposition header to extract filename
    // Expected format: attachment; filename="some_file.pdf" or attachment; filename=some_file.pdf
    const filenameMatch = contentDisposition.match(/filename[^;=\n]*=((['"]).*?\2|[^;\n]*)/);
    // Debug: log the regex match result
    console.debug('Filename regex match:', filenameMatch);
    if (filenameMatch?.[1]) {
      // Remove quotes if present
      const extracted = filenameMatch[1].replace(/['"]/g, '');
      console.debug('Extracted filename:', extracted);
      return extracted;
    }

    console.warn('Filename not found in Content-Disposition header');
    return null;
  }
}
