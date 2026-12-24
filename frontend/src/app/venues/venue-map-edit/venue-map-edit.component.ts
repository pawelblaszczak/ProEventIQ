import { ChangeDetectionStrategy, ChangeDetectorRef, Component, effect, inject, signal, computed, ViewChild, ElementRef, AfterViewInit, OnDestroy, OnInit, OnChanges, SimpleChanges, Input, Output, EventEmitter, untracked } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { MatCardModule } from '@angular/material/card';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatDividerModule } from '@angular/material/divider';
import { MatDialogModule, MatDialog } from '@angular/material/dialog';
import { MatSnackBarModule, MatSnackBar } from '@angular/material/snack-bar';
import { MatMenuModule } from '@angular/material/menu';
import { MatToolbarModule } from '@angular/material/toolbar';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatInputModule } from '@angular/material/input';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatSelectModule } from '@angular/material/select';
import { MatButtonToggleModule } from '@angular/material/button-toggle';
import Konva from 'konva';
import concaveman from 'concaveman';
import { Venue } from '../../api/model/venue';
import { VenueInput } from '../../api/model/venue-input';
import { Sector } from '../../api/model/sector';
import { Participant } from '../../api/model/participant';
import { Event } from '../../api/model/event';
import { Reservation } from '../../api/model/reservation';
import { ReservationInput } from '../../api/model/reservation-input';
import { ProEventIQService } from '../../api/api/pro-event-iq.service';
import { ConfirmationDialogService, ErrorDisplayComponent } from '../../shared';
import { firstValueFrom, Subject } from 'rxjs';
import { debounceTime } from 'rxjs/operators';
import { ChangeSectorNameDialogComponent } from './change-sector-name-dialog/change-sector-name-dialog.component';

/**
 * PERFORMANCE OPTIMIZATIONS APPLIED:
 * 
 * 1. Change Detection Strategy: OnPush - reduces Angular change detection cycles
 * 2. Object Caching: Cache Konva objects (seats, outlines, labels) to avoid recreation
 * 3. Efficient Rendering: Only render new/changed sectors instead of full re-render
 * 4. Reduced Draw Calls: Minimize batchDraw() calls, use single draw at end like KonvaTest
 * 5. Optimized Seat Rendering: Simple circle creation with basic event handlers
 * 6. Smart Re-render Control: needsFullRender flag to control when full re-render is required
 * 7. Drag Performance: Removed excessive draw calls during drag operations
 * 
 * These optimizations are inspired by the fast KonvaTest implementation that renders
 * 10,000 objects efficiently by creating objects once and minimizing redraws.
 */



interface EditableSector extends Sector {
  isSelected: boolean;
  isDragging: boolean;
  rotation: number;
  // Optional runtime-only marker used when a sector was created by duplicating an existing sector
  duplicatedFromSectorId?: number | null;
}


// Silence console.log for this component to reduce noisy output in browser console.
// We intentionally keep console.error and console.warn active so real issues still surface.
;(console as any).log = () => {};

@Component({
  selector: 'app-venue-map-edit',
  standalone: true,
  imports: [
    CommonModule,
    MatCardModule,
    MatButtonModule,
    MatIconModule,
    MatProgressSpinnerModule,
    MatDividerModule,
    MatDialogModule,
    MatSnackBarModule,
    MatMenuModule,
    MatToolbarModule,
    MatTooltipModule,
    MatInputModule,
    MatFormFieldModule,
    MatSelectModule,
    MatButtonToggleModule,
    FormsModule,
    RouterModule,
    ErrorDisplayComponent,
    TranslateModule
  ],
  templateUrl: './venue-map-edit.component.html',
  styleUrls: ['./venue-map-edit.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class VenueMapEditComponent implements OnInit, AfterViewInit, OnDestroy, OnChanges {
  private getSeatRenderRadius(): number {
    // Print maps need slightly smaller seat dots so dashed participant borders stay readable.
    return this.mode === 'print-map' ? 1.8 : 3;
  }

  private updateSeatAppearance(seat: Konva.Circle, participantId: number | null, group?: Konva.Group) {
    const color = this.getParticipantColor(participantId);
    seat.fill(color);
    
    const parent = group || (seat.getParent() as Konva.Group);
    if (!parent) return;

    const seatId = seat.getAttr('seatId') as number | undefined;
    const existingCrosses = seatId == null ? undefined : this.seatCrosses.get(seatId);
    if (existingCrosses) {
      existingCrosses[0].destroy();
      existingCrosses[1].destroy();
      this.seatCrosses.delete(seatId!);
    }

    // IMPORTANT: seat cross markers should only appear when seats are visible.
    // Otherwise toggling seats OFF should hide *all* seat-level visuals, including blocked markers.
    if (participantId === this.BLOCKED_PARTICIPANT_ID && this.showSeats()) {
        const seatName = seat.name();
        const crossName1 = `${seatName}-cross-1`;
        const crossName2 = `${seatName}-cross-2`;
        const x = seat.x();
        const y = seat.y();
        const r = seat.radius();
        
        const line1 = new Konva.Line({
            points: [x - r, y - r, x + r, y + r],
            stroke: '#000000', // Black cross
            strokeWidth: 1,
            name: crossName1,
            listening: false
        });
        
        const line2 = new Konva.Line({
            points: [x + r, y - r, x - r, y + r],
            stroke: '#000000',
            strokeWidth: 1,
            name: crossName2,
            listening: false
        });
        
        parent.add(line1);
        parent.add(line2);
        if (seatId != null) {
          this.seatCrosses.set(seatId, [line1, line2]);
        }
        // Ensure lines are on top of seat
        line1.moveToTop();
        line2.moveToTop();
    }
  }

  /**
   * Returns the number of seats reserved for a participant (from reservationData)
   */
  getReservedSeatsForParticipant(participant: Participant): number {
    if (!participant) return 0;
    this.ensureSeatAssignmentCounts();
    return this.seatAssignmentCounts.get(participant.participantId) ?? 0;
  }

  /** True when the participant's allocated seats differ from requested tickets */
  hasAllocationError(participant: Participant): boolean {
    if (!participant) return false;
    return this.getReservedSeatsForParticipant(participant) !== (participant.allTicketCount ?? 0);
  }

  getAllocationErrorHint(participant: Participant): string {
    const allocated = this.getReservedSeatsForParticipant(participant);
    const requested = participant.allTicketCount ?? 0;
    const prefix = 'EVENTS.DETAIL.PARTICIPANTS.';
    if (requested === 0) return this.translate.instant(prefix + 'ALLOCATION_HINT_UNEXPECTED', { allocated });
    if (allocated === 0) return this.translate.instant(prefix + 'NO_SEATS_ALLOCATED_WITH_REQUEST', { allocated, requested });
    if (allocated < requested) return this.translate.instant(prefix + 'ALLOCATION_HINT_PARTIAL', { allocated, requested });
    return this.translate.instant(prefix + 'ALLOCATION_HINT_OVER', { allocated, requested, diff: allocated - requested });
  }

  getBlockedSeatsCount(): number {
    this.ensureSeatAssignmentCounts();
    return this.blockedSeatCount;
  }

  private ensureSeatAssignmentCounts(): void {
    if (!this.seatAssignmentCountsDirty) return;

    this.seatAssignmentCounts.clear();
    this.blockedSeatCount = 0;
    const assignments = new Map<number, number | null>();

    for (const reservation of this.reservationData ?? []) {
      if (reservation.seatId != null) {
        assignments.set(reservation.seatId, reservation.participantId ?? null);
      }
    }
    this.pendingReservationMap.forEach(change => {
      assignments.set(change.seatId, change.participantId ?? null);
    });

    assignments.forEach(participantId => {
      if (participantId == null) return;
      this.seatAssignmentCounts.set(
        participantId,
        (this.seatAssignmentCounts.get(participantId) ?? 0) + 1
      );
      if (participantId === this.BLOCKED_PARTICIPANT_ID) {
        this.blockedSeatCount++;
      }
    });

    this.seatAssignmentCountsDirty = false;
  }

  @ViewChild('canvasContainer', { static: false }) canvasContainer!: ElementRef<HTMLDivElement>;
  @Input() mode: 'preview' | 'edit' | 'reservation' | 'reservation-preview' | 'print-map' = 'edit';
  @Input() venueData: Venue | null = null; // Allow venue data to be passed in
  @Input() eventData: Event | null = null; // Event context for reservation header
  @Input() reservationData: Reservation[] = []; // Existing reservations for the event
  @Input() participantData: Participant[] = []; // Participants for the event
  @Input() pendingReservationCount: number = 0; // Number of pending reservation updates from parent
  @Input() highlightedParticipantId: number | null = null; // Highlight a specific participant on the map
  
  // Outputs for reservation mode
  @Output() reservationChange = new EventEmitter<{
    id?: number;
    eventId: number;
  participantId?: number | null; // optional for unassignment (null = explicit unassign)
    seatId: number;
    oldParticipantId?: number;
  }>();
  // Parent-managed reservation control events
  @Output() reservationSave = new EventEmitter<void>();
  @Output() reservationCancel = new EventEmitter<void>();
  // Event context (only for reservation mode)
  // Exposed for template (reservation mode)
  readonly eventId = signal<number | null>(null);
  participants = signal<Participant[]>([]);
  participantFilter = signal('');
  allocationErrorsOnly = signal(false);

  anyAllocationErrors(): boolean {
    return this.participants().some(p => this.hasAllocationError(p));
  }

  /** Participants narrowed by the text filter and, when active, the allocation-errors toggle */
  visibleParticipants(): Participant[] {
    const term = this.participantFilter().trim().toLowerCase();
    const errorsOnly = this.allocationErrorsOnly() && this.anyAllocationErrors();
    if (!term && !errorsOnly) return this.participants();
    return this.participants().filter(p =>
      (!term || (p.name ?? '').toLowerCase().includes(term) || (p.address ?? '').toLowerCase().includes(term)) &&
      (!errorsOnly || this.hasAllocationError(p))
    );
  }
  participantsLoading = signal(false);
  participantsError = signal<string | null>(null);
  // Local signal to track pending reservation count for template reactivity
  pendingCountSignal = signal(0);
  // Reservation mode participant selection
  selectedParticipantId = signal<number | null>(null);
  readonly BLOCKED_PARTICIPANT_ID = -1;
  private readonly blockedSeatsClipboardStorageKey = 'proeventiq_blocked_seats_clipboard_v1';
  
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly venueApi = inject(ProEventIQService);
  private readonly confirmationDialog = inject(ConfirmationDialogService);
  private readonly translate = inject(TranslateService);
  private readonly snackBar = inject(MatSnackBar);
  private readonly dialog = inject(MatDialog);

  private readonly venueId = signal<number | null>(null);
  public venue = signal<Venue | null>(null);
  public loading = signal(true);
  public error = signal<string | null>(null);
  public saving = signal(false);

  formatDate(dateTime: string | undefined): string {
    if (!dateTime) return '';
    const date = new Date(dateTime);
    const locale = this.translate?.currentLang || 'en';
    return date.toLocaleDateString(locale, {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    });
  }

  formatDateTime(dateTime: string | undefined): string {
    if (!dateTime) return '';
    const date = new Date(dateTime);
    const locale = this.translate?.currentLang || 'en';
    // Date part
    const dateStr = date.toLocaleDateString(locale, {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    });
    // Time part (HH:mm)
    const timeStr = date.toLocaleTimeString(locale, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
    return `${dateStr}, ${timeStr}`;
  }
  
  // Konva objects
  private stage: Konva.Stage | null = null;
  private layer: Konva.Layer | null = null;
  private dragLayer: Konva.Layer | null = null; // Special layer for dragging operations
  private readonly sectorGroups = new Map<number, Konva.Group>();
  private readonly sectorSeats = new Map<number, Konva.Circle[]>(); // Cache seat objects
  private readonly seatsById = new Map<number, Konva.Circle>();
  private readonly seatCrosses = new Map<number, [Konva.Line, Konva.Line]>();
  private readonly sectorOutlines = new Map<number, Konva.Line>(); // Cache outline objects
  private readonly sectorLabels = new Map<number, { name: Konva.Text; seats: Konva.Text; blocked?: Konva.Text; bgRect?: Konva.Rect }>(); // Cache label objects
  private initialDragPositions = new Map<number, { x: number; y: number }>();
  private konvaInitialized = false;
  private needsFullRender = false; // Flag to control when full re-render is needed
  private seatTooltip: Konva.Label | null = null; // Tooltip for seat information
  // Simplified: we permanently disable expensive shadows; other visuals left intact.
  // Reservation seat coloring helpers
  // Unallocated seats should render white
  private readonly defaultSeatColor = '#f0f0f0';
  private readonly participantColors = [
    '#FF5722', '#E91E63', '#9C27B0', '#673AB7', '#3F51B5', 
    '#2196F3', '#03A9F4', '#00BCD4', '#009688', '#4CAF50',
    '#8BC34A', '#CDDC39', '#FFEB3B', '#FFC107', '#FF9800'
  ];

  // Track the original (backend) assignment for each seat so we can compute net changes
  private initialSeatAssignments = new Map<number, number | null>();
  // Map of pending reservation changes keyed by seatId for quick add/remove and deduplication
  private pendingReservationMap = new Map<number, {
    id?: number;
    eventId: number;
    participantId?: number | null;
    seatId: number;
    oldParticipantId?: number;
  }>();
  private readonly seatAssignmentCounts = new Map<number, number>();
  private blockedSeatCount = 0;
  private seatAssignmentCountsDirty = true;
  
  private getParticipantColor(participantId: number | null): string {
    // console.log('getParticipantColor called with participantId:', participantId);
    if (participantId === this.BLOCKED_PARTICIPANT_ID) {
      return '#ffffff'; // White color for blocked
    }
    
    // Check if we are highlighting a specific participant
    if (this.highlightedParticipantId !== null) {
      if (participantId === this.highlightedParticipantId) {
        // Continue to find this participant's specific color
      } else if (participantId != null) {
        // Allocated to someone else -> show as generic grey
        return '#aaaaaa';
      }
    }

    if (participantId == null) {
      // console.log('Returning default color for null participantId');
      return this.defaultSeatColor;
    }
  // Prefer the reactive participants list; fall back to the input participantData to avoid
  // race conditions where the parent passed participantData but we haven't synced the signal yet.
  const reactiveList = this.participants();
  const sourceList = (reactiveList && reactiveList.length > 0) ? reactiveList : (this.participantData ?? []);
  const p = sourceList.find(pp => pp.participantId === participantId);
    console.log('Found participant:', p);
    
    // Use participant's defined color or generate one based on ID
    if (p?.seatColor) {
      console.log('Using participant defined color:', p.seatColor);
      return p.seatColor;
    } else {
      // Generate a consistent color based on participant ID
      const colorIndex = participantId % this.participantColors.length;
      const generatedColor = this.participantColors[colorIndex];
      console.log('Generated color for participant:', generatedColor);
      return generatedColor;
    }
  }
  
  // Canvas and zoom settings
  canvasWidth = 3000;
  canvasHeight = 1500;
  public readonly baseCanvasWidth = signal(3000);
  public readonly baseCanvasHeight = signal(1500);
  private readonly canvasResizeSubject = new Subject<void>();
  private readonly zoomLevel = signal(1);
  public readonly showSeats = signal(false);
  public readonly showOrders = signal(false);
  public readonly sectorLabelMode = signal<'auto' | 'name' | 'name_seats' | 'none'>('name');

  setSectorLabelMode(mode: 'auto' | 'name' | 'name_seats' | 'none') {
    this.sectorLabelMode.set(mode);
    this.forceReRender();
  }

  private forceReRender() {
    if (!this.layer) return;
    
    // Destroy all sector groups
    this.sectorGroups.forEach(g => {
        // Clean up external nodes if any
        const sectorId = g.getAttr('sector')?.sectorId;
        if (sectorId) {
          try { this.removeExternalLabelNodesForSector(sectorId); } catch { /* ignore */ }
        }
        g.destroy();
    });
    this.sectorGroups.clear();
    this.sectorSeats.clear();
    this.seatsById.clear();
    this.seatCrosses.clear();
    this.sectorOutlines.clear();
    this.sectorLabels.clear();
    
    this.renderSectors();
    this.layer.batchDraw();
  }
  private readonly maxZoom = 5;
  private readonly minZoom = 0.5;
  private readonly zoomIncrement = 0.2;
  private resizeObserver: ResizeObserver | null = null;
  private readonly resizeHandler = () => {
    this.resizeCanvas();
  };
  
  // Edit state
  editableSectors = signal<EditableSector[]>([]);
  selectedSectors = signal<EditableSector[]>([]);
  selectedSector = signal<EditableSector | null>(null); // Keep for backward compatibility
  // Immutable snapshot of the venue sectors as originally loaded (used to revert changes on cancel)
  private originalSectorsSnapshot: Sector[] | null = null;
  // Map from sectorId -> original order number captured at load time
  private originalSectorOrderMap = new Map<number, number | null>();
  // Inline editing state for sector name in selection panel
  editingSectorId = signal<number | null>(null);
  editingSectorName = signal<string>('');
  // Inline editing state for sector order number
  editingOrderSectorId = signal<number | null>(null);
  editingSectorOrder = signal<number>(1);
  // Edit mode: 'sectors' or 'labels'
  editMode = signal<'sectors' | 'labels'>('sectors');
  hasChanges = signal(false);  // Grid settings
  private settingsLoaded = false; // Track if view settings have been loaded from storage
  hasReservationChanges = signal(false);  // Track reservation changes in reservation mode
  hasParticipantLabelChanges = signal(false); // Track participant label changes in print-map mode
  pendingReservationChanges: Array<{
    id?: number;
    eventId: number;
  participantId?: number | null;
    seatId: number;
    oldParticipantId?: number;
  }> = [];
  // Raw JSON text used for import layout textarea
  importJsonText: string = '';
  
  participantLabelChanges = new Map<number, {labelX: number, labelY: number, labelRotation: number}>();

  // Computed signal that returns true if there are any changes (venue or reservation)
  readonly hasAnyChanges = computed(() => {
    if (this.mode === 'reservation') {
      return this.hasReservationChanges();
    }
    if (this.mode === 'print-map') {
      return this.hasParticipantLabelChanges();
    }
    return this.hasChanges();
  });

  // Template-friendly helper to check for reservation-like modes (interactive + preview + print-map)
  public isReservationLike(): boolean {
    return this.mode === 'reservation' || this.mode === 'reservation-preview' || this.mode === 'print-map';
  }
  showGrid = signal(true);
  gridSize = 20;
  
  // Snap settings
  snapStep = signal(5);
  
  // HTML container panning state (used for both preview and edit mode Alt+drag)
  private isHtmlPanning = false;
  private htmlPanStart = { x: 0, y: 0 };
  private htmlScrollStart = { left: 0, top: 0 };
  private cdr = inject(ChangeDetectorRef);
  constructor() {
    // Resize canvas initially and on window resize
    this.resizeCanvas();
    window.addEventListener('resize', this.resizeHandler);

    // Track changes for unsaved work warning
    effect(() => {
      if (this.hasChanges()) {
        window.addEventListener('beforeunload', this.handleBeforeUnload);
      } else {
        window.removeEventListener('beforeunload', this.handleBeforeUnload);
      }
    });

    // Set up effects to watch for changes (must be in constructor for injection context)
    effect(() => {
      if (this.editableSectors().length > 0 && this.layer) {
        try {
          const trace = this.editableSectors().map(s => ({ sectorId: s.sectorId, orderNumber: s.orderNumber }));
          console.log('Effect: editableSectors changed (trace):', trace);
          try { console.log('Effect (JSON):', JSON.stringify(trace)); } catch(_) { /* ignore */ }
        } catch (e) { /* ignore logging errors */ }
        // Only do a full re-render if no sectors are currently being dragged
        const hasDraggingSectors = this.editableSectors().some(s => s.isDragging);
        
        if (!hasDraggingSectors && this.needsFullRender) {
          this.renderSectors();
          this.needsFullRender = false;
        }
        // Otherwise, don't re-render during drag operations to prevent flicker
      }
    });

    effect(() => {
      if (this.layer) {
        console.log('Grid visibility changed:', this.showGrid());
        if (this.showGrid()) {
          this.renderGrid();
        } else {
          this.clearGrid();
        }
      }
    });

    // Watch for venue changes to initialize Konva when venue loads
    effect(() => {
      if (this.venue() && !this.konvaInitialized) {
        // Use setTimeout to ensure the DOM is updated
        setTimeout(() => {
          this.initializeKonva();
        }, 0);
      }
    });
    
    // Watch for reservation and participant data changes (reservation mode)
    effect(() => {
      // Apply reservations when in reservation-like modes and Konva is ready
      if ((this.mode === 'reservation' || this.mode === 'reservation-preview' || this.mode === 'print-map') && this.konvaInitialized) {
        this.applyReservationsToSeats();
        console.log('Effect: Applied reservations to seats (reservation-like mode)');
      }
    });

    // Re-apply z-ordering when mode changes so external hints remain on top across modes
    effect(() => {
      // Access mode as reactive dependency via a dummy signal if needed (mode is @Input primitive)
      if (this.konvaInitialized) {
        try { this.fixLayerZOrder(); this.layer?.batchDraw(); } catch { /* ignore */ }
      }
    });
    
    // Load view settings when venue is available
    effect(() => {
      const v = this.venue();
      if (v && v.venueId && !this.settingsLoaded) {
        untracked(() => this.loadViewSettings(v.venueId!));
      }
    }, { allowSignalWrites: true });

    // Save view settings when they change
    effect(() => {
      const v = this.venue();
      // Read signals to track dependencies
      const z = this.zoomLevel();
      const l = this.sectorLabelMode();
      const s = this.showSeats();
      const o = this.showOrders();
      const g = this.showGrid();
      const snap = this.snapStep();
      
      if (v && v.venueId && this.settingsLoaded) {
        untracked(() => this.saveViewSettings(v.venueId!));
      }
    });

    // Add keyboard event listeners
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);

    // Step 1: immediately disable the first feature (shadows) for baseline comparison
  // Apply shadow disabling once (no dynamic flags retained)
  console.log('[Perf] Shadows disabled permanently for performance');
  }  ngAfterViewInit() {
    // Konva initialization will be handled by the effect when venue loads
    // Use multiple timeouts to ensure proper layout
    setTimeout(() => {
      this.resizeCanvas();
      
      // Set up ResizeObserver for the canvas container
      if (this.canvasContainer?.nativeElement) {
        this.resizeObserver = new ResizeObserver(() => {
          this.resizeCanvas();
        });
        this.resizeObserver.observe(this.canvasContainer.nativeElement);
      }
    }, 100);
    
    // Additional resize after a longer delay to catch any layout changes
    setTimeout(() => {
      this.resizeCanvas();
    }, 500);
  }

  ngOnChanges(changes: SimpleChanges) {
    // Handle input data changes for reservation-like modes (interactive reservation and read-only preview)
    if (this.mode === 'reservation' || this.mode === 'reservation-preview' || this.mode === 'print-map') {
      // If parent provided event data, capture its id for navigation
      if (changes['eventData'] && this.eventData) {
        try {
          const evId = (this.eventData as Event).eventId;
          this.eventId.set(evId ?? null);
          console.log('ngOnChanges: eventId set from eventData ->', evId);
        } catch (e) {
          // ignore
        }
      }
      let shouldApplyReservations = false;
      
      if (changes['participantData'] && this.participantData) {
        this.participants.set(this.participantData);
        console.log('Updated participants from input:', this.participantData.length);
        // If we have reservations, reapply them with new participant data
        if (this.reservationData && this.reservationData.length > 0) {
          shouldApplyReservations = true;
        }
      }
      
      if (changes['reservationData'] && this.reservationData) {
        console.log('Updated reservations from input:', this.reservationData.length);
        this.seatAssignmentCountsDirty = true;
        shouldApplyReservations = true;
      }
      
      if (changes['highlightedParticipantId']) {
        console.log('Updated highlighted participant from input:', this.highlightedParticipantId);
        shouldApplyReservations = true;
      }

  if (shouldApplyReservations) {
        // Apply reservations to seats after the view is initialized
        setTimeout(() => {
          this.applyReservationsToSeats();
        }, 100); // Increased timeout to ensure proper initialization
      }
      // If parent provides pendingReservationCount, reflect it in hasReservationChanges
      if (changes['pendingReservationCount']) {
        try {
          const val = Number(this.pendingReservationCount) || 0;
          this.hasReservationChanges.set(val > 0);
          console.log('ngOnChanges: pendingReservationCount updated ->', val);
        } catch (e) {
          // ignore
        }
      }
    }
  }

  private loadViewSettings(venueId: number) {
    try {
      const key = `proeventiq_venue_map_settings_${venueId}_${this.mode}`;
      const saved = localStorage.getItem(key);
      if (saved) {
        const settings = JSON.parse(saved);
        console.log('Loading view settings for venue', venueId, this.mode, settings);
        
        if (typeof settings.zoomLevel === 'number') {
          this.zoomLevel.set(settings.zoomLevel);
        }
        if (settings.sectorLabelMode) {
          this.sectorLabelMode.set(settings.sectorLabelMode);
        }
        if (typeof settings.showSeats === 'boolean') {
          this.showSeats.set(settings.showSeats);
        }
        if (typeof settings.showOrders === 'boolean') {
          this.showOrders.set(settings.showOrders);
        }
        if (typeof settings.showGrid === 'boolean') {
          this.showGrid.set(settings.showGrid);
        }
        if (typeof settings.snapStep === 'number') {
          this.snapStep.set(settings.snapStep);
        }
        
        // Apply loaded settings
        // Note: applyZoom might be skipped if stage not ready, but initializeKonva will call it later
        this.applyZoom(); 
        this.forceReRender();
        // showGrid is handled by effect
      }
    } catch (e) {
      console.error('Failed to load view settings', e);
    } finally {
      this.settingsLoaded = true;
    }
  }

  private saveViewSettings(venueId: number) {
    if (!this.settingsLoaded) return;
    
    try {
      const key = `proeventiq_venue_map_settings_${venueId}_${this.mode}`;
      const settings = {
        zoomLevel: this.zoomLevel(),
        sectorLabelMode: this.sectorLabelMode(),
        showSeats: this.showSeats(),
        showOrders: this.showOrders(),
        showGrid: this.showGrid(),
        snapStep: this.snapStep()
      };
      localStorage.setItem(key, JSON.stringify(settings));
    } catch (e) {
      console.error('Failed to save view settings', e);
    }
  }

  ngOnInit() {
    this.translate.onLangChange.subscribe(() => {
      this.cdr.markForCheck();
    });

    // Setup debounced canvas resize
    this.canvasResizeSubject.pipe(
      debounceTime(1000)
    ).subscribe(() => {
      this.applyZoom();
      if (this.showGrid()) {
        this.renderGrid();
      }
    });

    // Initialize venue data based on mode
    if (this.mode === 'preview' && this.venueData) {
      // Preview mode: use passed venue data
      this.venue.set(this.venueData);
      this.loading.set(false);
      this.initializeEditableSectors(this.venueData);
    } else if ((this.mode === 'reservation' || this.mode === 'reservation-preview' || this.mode === 'print-map') && this.venueData) {
      // Reservation mode: use passed venue data and initialize participants/reservations
      this.venue.set(this.venueData);
      this.loading.set(false);
      this.initializeEditableSectors(this.venueData);
      
      // Set participants and apply reservations if data is available
      if (this.participantData) {
        this.participants.set(this.participantData);
        console.log('Reservation mode - initialized participants:', this.participantData.length);
      }
    } else {
      // Edit mode: fetch venue from route parameter
      this.route.paramMap.subscribe(params => {
        const idParam = params.get('venueId'); // Changed from 'id' to 'venueId' to match route
        const id = idParam ? Number(idParam) : null;
        this.venueId.set(id);
        console.log('Edit mode - venue ID from route:', id);
        if (id !== null && !isNaN(id))  {
          this.fetchVenue(id);
        } else {
          console.error('No venue ID found in route parameters');
          this.error.set(this.translate.instant('MESSAGES.NO_VENUE_ID'));
          this.loading.set(false);
        }
      });

      // Read query params for reservation mode and eventId
      this.route.queryParamMap.subscribe(qp => {
        const modeParam = qp.get('mode');
        if (modeParam === 'reservation') {
          this.mode = 'reservation';
        }
        const eventIdParam = qp.get('eventId');
        if (eventIdParam) {
          const evId = Number(eventIdParam);
            if (!isNaN(evId)) {
              this.eventId.set(evId);
              if (this.mode === 'reservation') {
                this.loadParticipants(evId);
              }
            }
        }
      });
    }
  }

  loadParticipants(eventId: number) {
    this.participantsLoading.set(true);
    this.participantsError.set(null);
    this.venueApi.eventsEventIdParticipantsGet(eventId).subscribe({
      next: (data) => {
        this.participants.set(data || []);
        this.participantsLoading.set(false);
      },
      error: (err) => {
        console.error('Failed loading participants', err);
        this.participantsError.set(this.translate.instant('MESSAGES.LOAD_PARTICIPANTS_FAILED'));
        this.participantsLoading.set(false);
      }
    });
  }

  // Select / toggle a participant in reservation mode
  selectParticipant(p: Participant) {
    if (this.mode !== 'reservation') return;
    const current = this.selectedParticipantId();
    const newId = current === p.participantId ? null : p.participantId;
    this.selectedParticipantId.set(newId);
    
    // If highlight was active, update it to follow the new selection (if it's a real participant)
    if (this.highlightedParticipantId !== null) {
      this.highlightedParticipantId = (newId !== this.BLOCKED_PARTICIPANT_ID) ? newId : null;
      this.updateAllSeatsAppearance();
    }
  }

  isParticipantSelected(p: Participant): boolean {
    return this.selectedParticipantId() === p.participantId;
  }

  // Toggle highlighting for the currently selected participant in reservation mode
  public toggleHighlightSelected(): void {
    const selectedId = this.selectedParticipantId();
    // Only allow highlighting for actual participants (not null or blocked)
    if (selectedId === null || selectedId === this.BLOCKED_PARTICIPANT_ID) {
      if (this.highlightedParticipantId !== null) {
        this.highlightedParticipantId = null;
        this.updateAllSeatsAppearance();
      }
      return;
    }

    // Toggle: if already highlighted, turn off. Otherwise highlight selected.
    if (this.highlightedParticipantId === selectedId) {
      this.highlightedParticipantId = null;
    } else {
      this.highlightedParticipantId = selectedId;
    }
    
    this.updateAllSeatsAppearance();
  }

  /**
   * Refreshes the color and visual state of all seats across all sectors
   * without resetting the authoritative reservation data or pending changes.
   */
  private updateAllSeatsAppearance(): void {
    if (!this.layer) return;
    
    this.sectorSeats.forEach(seats => {
      seats.forEach(seat => {
        const pid = seat.getAttr('participantId');
        this.updateSeatAppearance(seat, pid);
      });
    });
    
    this.layer.batchDraw();
  }

  clearSelectedParticipant() {
    this.selectedParticipantId.set(null);
    if (this.highlightedParticipantId !== null) {
      this.highlightedParticipantId = null;
      this.updateAllSeatsAppearance();
    }
  }

  // Add pending reservation change (reservation mode)
  private addPendingReservationChange(change: {
    id?: number;
    eventId: number;
  participantId?: number | null;
    seatId: number;
    oldParticipantId?: number;
  }, options?: { skipRefresh?: boolean }) {
    // Manage local pending map so we know the net state vs initial assignments.
    // Also keep emitting the change to the parent for backward compatibility.
    try {
      const seatId = change.seatId;
      const eventId = change.eventId;

      // Find the Konva seat object to read current visual assignment
      const seat = this.getSeatById(seatId);
      const currentPid = seat ? (seat.getAttr('participantId') as number | null | undefined) ?? null : null;
      const originalPid = this.initialSeatAssignments.has(seatId) ? this.initialSeatAssignments.get(seatId) ?? null : (seat ? (seat.getAttr('originalParticipantId') as number | null | undefined) ?? null : null);

      if (currentPid === originalPid) {
        // No net change for this seat -> remove any pending entry
        if (this.pendingReservationMap.has(seatId)) {
          this.pendingReservationMap.delete(seatId);
        }
      } else {
        // There is a net change -> store/replace pending entry for this seat
        // Always store participantId property explicitly.
        // Use null to indicate an explicit unassignment so callers can distinguish
        // "no pending info" (no map entry) from "pending unassign" (participantId === null).
        const pending = {
          id: change.id,
          eventId,
          participantId: currentPid === null ? null : currentPid,
          seatId,
          oldParticipantId: originalPid ?? undefined
        };
        this.pendingReservationMap.set(seatId, pending);
      }

      // Refresh the array and flag
      this.pendingReservationChanges = Array.from(this.pendingReservationMap.values());
      this.hasReservationChanges.set(this.pendingReservationChanges.length > 0);
      this.seatAssignmentCountsDirty = true;
      // Update reactive pending count so templates depending on counts update immediately
      this.pendingCountSignal.set(this.pendingReservationChanges.length);
      // Panel counts are read via methods (not signals); OnPush needs an explicit nudge
      this.cdr.markForCheck();

      // Only refresh visuals/labels when caller doesn't opt-out (bulk operations opt-out)
      if (!options?.skipRefresh) {
        // Update sector allocation labels to reflect changed pending assignments
        this.refreshSectorAllocationLabels();
        // Note: do NOT emit incremental reservationChange here to avoid parent immediately
        // applying the change and echoing reservationData back which would clear our
        // local pending state. We will emit batch changes on save via
        // saveReservationChanges() / reservationSave for parent persistence.
        console.log('Managed reservation change:', change, 'pendingCount=', this.pendingReservationChanges.length);
      }
    } catch (e) {
      console.error('Failed to add pending reservation change', e, change);
      // Fallback: still emit so parent receives it
      try { this.reservationChange.emit(change); } catch (er) { /* ignore */ }
    }
  }

  // Helper to find a Konva seat circle by seatId across all sectors
  private getSeatById(seatId: number): Konva.Circle | undefined {
    return this.seatsById.get(seatId);
  }

  // Helper method to find existing reservation ID for a seat
  private findReservationIdForSeat(seatId: number): number | undefined {
    const existingReservation = this.reservationData.find(r => r.seatId === seatId);
    return existingReservation?.id;
  }

  // Helper method to find existing reservation ID for a participant and seat combination
  private findReservationIdForParticipantSeat(participantId: number, seatId: number): number | undefined {
    const existingReservation = this.reservationData.find(r => 
      r.participantId === participantId && r.seatId === seatId
    );
    return existingReservation?.id;
  }

  // Helper method to compute allocated and blocked stats for a list of seat IDs
  private computeSeatStats(seatIds: number[]): { allocated: number, blocked: number } {
    let allocated = 0;
    let blocked = 0;
    for (const sid of seatIds) {
      if (sid == null) continue;
      
      let pid: number | null | undefined;

      // Pending change override
      const pending = this.pendingReservationMap.get(sid);
      if (pending) {
        pid = pending.participantId;
      } else if (this.initialSeatAssignments.has(sid)) {
        // Original assignment
        pid = this.initialSeatAssignments.get(sid);
      } else {
        // Fallback
        const res = this.reservationData.find(r => r.seatId === sid);
        pid = res?.participantId;
      }

      if (pid != null) {
        allocated++;
        if (pid === this.BLOCKED_PARTICIPANT_ID) {
          blocked++;
        }
      }
    }
    return { allocated, blocked };
  }



  // Refresh the seats labels for all sectors so allocation counts reflect
  // pending and initial assignments. This is called when pendingReservationMap
  // or initial assignments change so the Konva labels update live.
  private refreshSectorAllocationLabels(): void {
    if (!this.layer) return;
    try {
      this.sectorLabels.forEach((lbl, sectorId) => {
        try {
          // Gather seatIds for this sector from cached Konva seat objects
          const seats = this.sectorSeats.get(sectorId) ?? [];
          const seatIds: number[] = seats.map(s => s.getAttr('seatId')).filter((id: any) => typeof id === 'number');
          const total = seatIds.length > 0 ? seatIds.length : (this.editableSectors().find(s => s.sectorId === sectorId)?.numberOfSeats ?? 0);
          const seatsLabel = this.translate.instant('VENUES.COMMON.SEATS');
          let text = `${seatsLabel}: ${total}`;
          let blockedText = '';
          if (this.isReservationLike()) {
            const stats = this.computeSeatStats(seatIds);
            text = `${seatsLabel}: ${stats.allocated - stats.blocked} / ${total - stats.blocked}`;
            if (stats.blocked > 0) {
              const blockedLabel = this.translate.instant('VENUES.MAP.BLOCKED').toLowerCase();
              blockedText = `${stats.blocked} ${blockedLabel}`;
            }
          }
          lbl.seats.text(text);
          if (lbl.blocked) {
            lbl.blocked.text(blockedText);
            
            // Fix visibility logic:
            // If external (bubble), blocked text should be visible if text exists.
            // If internal, blocked text only visible in 'name_seats' mode.
            const isExternal = lbl.blocked.getAttr('externalLabel');
            let isVisible = false;
            const hasText = blockedText !== '';
            
            if (isExternal) {
                 // For labels in the external bubble, we generally show the blocked line if content exists
                 // BUT we must not force it visible if the bubble is currently hidden (not hovered/Alt).
                 // We check lbl.seats.visible() as a proxy for "bubble is visible".
                 isVisible = hasText && lbl.seats.visible();
                 
                 // Special case: In 'name_seats' mode, the bubble matches internal rules? 
                 // Actually, bubbles are 'external' implies they follow bubble rules.
                 // However, we earlier defined that bubble shows seats+blocked in 'name' mode.
            } else {
                 isVisible = hasText && this.sectorLabelMode() === 'name_seats';
            }

            lbl.blocked.visible(isVisible);
            
            if (lbl.bgRect) {
               const bgPadding = 6;
               let bgHeight = lbl.name.height() + lbl.seats.height() + bgPadding * 2 + 4;
               if (isVisible) {
                  bgHeight += lbl.blocked.height() + 2;
               }
               // We don't just set height here; we trigger the full position update to handle width/centering too
               const group = this.sectorGroups.get(sectorId);
               if (group) {
                 const updatePos = group.getAttr('_updateExternalPositions');
                 if (typeof updatePos === 'function') {
                    // This will recalculate bgRect size and all positions
                    try { updatePos(); } catch { /* ignore */ }
                 } else {
                    // Fallback if no updater (should not happen for external labels)
                    lbl.bgRect.height(bgHeight);
                 }
               }
            }
          }
        } catch (e) {
          // ignore per-sector label errors
        }
      });
      this.layer.batchDraw();
    } catch (e) {
      // ignore refresh errors
    }
  }

  // Save all pending reservation changes
  private async saveReservationChanges() {
    // Rebuild pendingReservationChanges from the authoritative map in case of any desync
    this.pendingReservationChanges = Array.from(this.pendingReservationMap.values());
    if (this.pendingReservationMap.size === 0 || this.pendingReservationChanges.length === 0) {
      // Provide user feedback even when there are no changes to save
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.NO_CHANGES'), this.translate.instant('BUTTON.CLOSE'), {
        duration: 2000,
        horizontalPosition: 'center',
        verticalPosition: 'top'
      });
      // keep hasReservationChanges accurate
      this.hasReservationChanges.set(false);
      return;
    }
    
    try {
      this.saving.set(true);
      console.log('Emitting reservation changes to parent...', this.pendingReservationChanges);

      // Emit each pending change so parent updates its batch list
      for (const change of this.pendingReservationChanges) {
        this.reservationChange.emit(change);
      }

      // Signal parent to persist the batch of changes
      this.reservationSave.emit();

      // Clear local pending changes and maps (parent will handle the actual HTTP save)
      this.pendingReservationChanges = [];
      this.pendingReservationMap.clear();
      this.hasReservationChanges.set(false);
  this.pendingCountSignal.set(0);
  // Refresh labels to reflect that pending changes were committed/cleared
  this.refreshSectorAllocationLabels();

    } finally {
      this.saving.set(false);
    }
  }

  // Apply existing reservations to seats (reservation mode)
  private applyReservationsToSeats() {
    console.log('applyReservationsToSeats called');
    console.log('reservationData:', this.reservationData);
    // Ensure participants signal is populated from input if it's empty to avoid race issues
    if ((this.participants() == null || this.participants().length === 0) && this.participantData && this.participantData.length > 0) {
      console.log('applyReservationsToSeats: populating participants from participantData input');
      this.participants.set(this.participantData);
    }
    console.log('participants:', this.participants());
    console.log('layer exists:', !!this.layer);
    
    if (!this.reservationData || !this.layer) {
      console.log('Early return: missing reservationData or layer');
      return;
    }
    
    console.log('Total seats found:', this.seatsById.size);
    
    // Reset local initial assignments and pending changes when reapplying
    this.initialSeatAssignments.clear();
    this.pendingReservationMap.clear();
    this.pendingReservationChanges = [];
    this.hasReservationChanges.set(false);
    this.seatAssignmentCountsDirty = true;
  // Reset reactive pending count so participant panel updates
  this.pendingCountSignal.set(0);

    // Clear existing visual assignments; originalParticipantId will be set below when reservation exists
    this.seatsById.forEach(seat => {
      seat.setAttr('participantId', null);
      seat.setAttr('originalParticipantId', null);
      this.updateSeatAppearance(seat, null);
    });
    
    // Apply reservations
    this.reservationData.forEach(reservation => {
      console.log('Processing reservation:', reservation);
      if (reservation.seatId && reservation.participantId) {
        const seat = this.seatsById.get(reservation.seatId);
        console.log('Found seat for reservation:', !!seat, 'seatId:', reservation.seatId);
        if (seat) {
          console.log('Applying color to seat for participant:', reservation.participantId);
          // Set both the current participant assignment and the original backend owner
          seat.setAttr('participantId', reservation.participantId);
          seat.setAttr('originalParticipantId', reservation.participantId);
          this.updateSeatAppearance(seat, reservation.participantId);
          // Record initial assignment for change tracking
          this.initialSeatAssignments.set(reservation.seatId, reservation.participantId);
        }
      }
    });

    // Re-apply seat visibility rules after updating appearances.
    // This prevents blocked-seat markers from flashing/remaining visible when the user has toggled seats OFF
    // (e.g. after re-render triggered by label-mode changes).
    this.updateSeatsVisibility();

    this.layer.batchDraw();
    console.log('applyReservationsToSeats completed');
  // Ensure labels reflect new authoritative initial assignments
  this.refreshSectorAllocationLabels();
  
  // In print-map mode, render participant grouping borders and labels
  if (this.mode === 'print-map') {
    this.renderPrintMapParticipantGroups();
  }
  }

  // Store print-map participant label groups for cleanup and dragging
  private printMapParticipantGroups: Konva.Group[] = [];
  private readonly printMapLabelByParticipant = new Map<number, Konva.Label>();
  selectedPrintMapParticipantId = signal<number | null>(null);

  public canRotateSelectedPrintMapLabel(): boolean {
    const selectedPid = this.selectedPrintMapParticipantId();
    return selectedPid != null && this.printMapLabelByParticipant.has(selectedPid);
  }

  public rotateSelectedPrintMapLabel(clockwise: boolean): void {
    if (this.mode !== 'print-map') return;
    const selectedPid = this.selectedPrintMapParticipantId();
    if (selectedPid == null) return;

    const labelGroup = this.printMapLabelByParticipant.get(selectedPid);
    if (!labelGroup) return;

    const step = clockwise ? 5 : -5;
    const nextRotation = Math.round(labelGroup.rotation() + step);
    labelGroup.rotation(nextRotation);
    this.participantLabelChanges.set(selectedPid, {
      labelX: labelGroup.x(),
      labelY: labelGroup.y(),
      labelRotation: nextRotation
    });
    this.hasParticipantLabelChanges.set(true);
    this.updatePrintMapLabelSelectionVisual();
    this.layer?.batchDraw();
  }

  private updatePrintMapLabelSelectionVisual(): void {
    const selectedPid = this.selectedPrintMapParticipantId();
    this.printMapLabelByParticipant.forEach((labelGroup, pid) => {
      const tag = labelGroup.findOne('Tag') as Konva.Tag | null;
      if (!tag) return;
      const isSelected = selectedPid === pid;
      tag.strokeWidth(isSelected ? 2 : 1);
      tag.shadowBlur(isSelected ? 5 : 3);
    });
  }

  /**
   * Renders dotted borders around each participant's seats and draggable name labels.
   * Used exclusively in 'print-map' mode for generating printable reservation maps.
   */
  private renderPrintMapParticipantGroups(): void {
    if (!this.layer) return;

    // Clean up existing print-map groups
    this.printMapParticipantGroups.forEach(g => g.destroy());
    this.printMapParticipantGroups = [];
    this.printMapLabelByParticipant.clear();

    // Keep currently selected participant only if we still have a label for it after render
    const previouslySelectedPid = this.selectedPrintMapParticipantId();

    // Collect all seats per participant across all sectors (excluding blocked and unassigned)
    const participantSeatsMap = new Map<number, { seats: Konva.Circle[], participant: Participant }>();
    const participantsList = this.participants()?.length ? this.participants() : (this.participantData || []);

    this.sectorSeats.forEach((seats) => {
      seats.forEach(seat => {
        const pid = seat.getAttr('participantId') as number | null;
        if (pid == null || pid === this.BLOCKED_PARTICIPANT_ID) return;

        if (!participantSeatsMap.has(pid)) {
          const participant = participantsList.find(p => p.participantId === pid);
          if (participant) {
            participantSeatsMap.set(pid, { seats: [], participant });
          }
        }
        const entry = participantSeatsMap.get(pid);
        if (entry) {
          entry.seats.push(seat);
        }
      });
    });

    // Get the inverse of the layer's absolute transform to convert screen coords to layer-local coords
    const layerTransform = this.layer!.getAbsoluteTransform().copy().invert();

    // For each participant, draw a convex hull border and a draggable name label
    participantSeatsMap.forEach(({ seats, participant }, pid) => {
      if (seats.length === 0) return;

      // Get seat positions in layer-local coordinate space
      // (accounts for stage zoom and sector group position/rotation)
      const positions = seats.map(seat => {
        const absPos = seat.getAbsolutePosition();
        return layerTransform.point(absPos);
      });

      // Compute concave hull with a tight margin so adjacent participant groups do not overlap.
      const seatRadius = this.getSeatRenderRadius(); // match the rendered seat radius
      const hullMargin = 1.4;
      const padding = seatRadius + hullMargin;
      
      // To create a padded hull, we add cushioned points for each seat in a circle.
      // Using 12 points ensures smooth corners, regardless of sector rotation.
      const pts: [number, number][] = [];
      positions.forEach(p => {
        const numPoints = 12;
        for (let i = 0; i < numPoints; i++) {
          const angle = (i * 2 * Math.PI) / numPoints;
          pts.push([p.x + Math.cos(angle) * padding, p.y + Math.sin(angle) * padding]);
        }
      });
      
      // Use concaveman to generate a concave hull.
      // A lengthThreshold of 15 prevents dipping into the small gaps between seats, eliminating wavy/scalloped edges.
      const rawHull = concaveman(pts, 1.5, 15);
      const expandedHull = rawHull.map((p: number[]) => ({ x: p[0], y: p[1] }));

      if (expandedHull.length < 2) return;

      // Create a group to hold the border and label
      const group = new Konva.Group({
        listening: true,
        name: `print-map-participant-${pid}`
      });

      // Draw dotted border
      const points = expandedHull.flatMap((p: {x: number, y: number}) => [p.x, p.y]);
      const borderColor = participant.seatColor || this.getParticipantColor(pid);
      const border = new Konva.Line({
        points,
        closed: true,
        stroke: borderColor,
        strokeWidth: 1,
        dash: [4, 3],
        dashOffset: (Math.abs(pid) % 7) * 1.5,
        lineJoin: 'round',
        lineCap: 'round',
        // Tension removed to prevent uncontrolled wiggling on straight spans
        fill: 'transparent',
        listening: false
      });
      group.add(border);

      // Calculate label position (center-top of the hull)
      const minX = Math.min(...expandedHull.map((p: {x: number, y: number}) => p.x));
      const maxX = Math.max(...expandedHull.map((p: {x: number, y: number}) => p.x));
      const minY = Math.min(...expandedHull.map((p: {x: number, y: number}) => p.y));
      
      const savedLabel = this.participantLabelChanges.get(pid);
      let labelX = savedLabel ? savedLabel.labelX : (participant.labelX ?? ((minX + maxX) / 2));
      let labelY = savedLabel ? savedLabel.labelY : (participant.labelY ?? (minY - 16));
      const labelRotation = savedLabel ? savedLabel.labelRotation : (participant.labelRotation ?? 0);
      
      // Calculate true centroid of the seats
      const sumX = positions.reduce((sum, p) => sum + p.x, 0);
      const sumY = positions.reduce((sum, p) => sum + p.y, 0);
      const centroidX = sumX / positions.length;
      const centroidY = sumY / positions.length;
      
      // Find the seat closest to the centroid to guarantee the line points inside the group
      let closestSeat = positions[0];
      let minDist = Infinity;
      positions.forEach(p => {
        const dist = Math.pow(p.x - centroidX, 2) + Math.pow(p.y - centroidY, 2);
        if (dist < minDist) {
          minDist = dist;
          closestSeat = p;
        }
      });
      const targetX = closestSeat.x;
      const targetY = closestSeat.y;

      // Draw line pointing to the center of group
      const leaderLine = new Konva.Line({
        points: [labelX, labelY, targetX, targetY],
        stroke: borderColor,
        strokeWidth: 1,
        dash: [2, 2],
        listening: false
      });
      group.add(leaderLine);

      // Create a draggable label (similar to sector name tooltips)
      const labelGroup = new Konva.Label({
        x: labelX,
        y: labelY,
        rotation: labelRotation,
        draggable: true,
        name: `print-map-label-${pid}`
      });

      labelGroup.add(new Konva.Tag({
        fill: '#ffffff',
        stroke: borderColor,
        strokeWidth: 1,
        cornerRadius: 3,
        shadowColor: 'rgba(0,0,0,0.15)',
        shadowBlur: 3,
        shadowOffsetY: 1
      }));

      labelGroup.add(new Konva.Text({
        text: participant.name || `Participant ${pid}`,
        fontSize: 11,
        fontFamily: 'Arial, sans-serif',
        fill: '#333333',
        padding: 4
      }));

      // Change cursor on hover
      labelGroup.on('mouseenter', () => {
        if (this.stage) this.stage.container().style.cursor = 'move';
      });
      labelGroup.on('mouseleave', () => {
        if (this.stage) this.stage.container().style.cursor = 'default';
      });

      // Update leader line points on drag
      labelGroup.on('dragmove', () => {
        leaderLine.points([labelGroup.x(), labelGroup.y(), targetX, targetY]);
      });
      
      // Save position on drag end
      labelGroup.on('dragend', () => {
        this.participantLabelChanges.set(pid, {
          labelX: labelGroup.x(),
          labelY: labelGroup.y(),
          labelRotation: Math.round(labelGroup.rotation())
        });
        this.hasParticipantLabelChanges.set(true);
      });

      labelGroup.on('click tap', (evt) => {
        evt.cancelBubble = true;
        this.selectedPrintMapParticipantId.set(pid);
        this.updatePrintMapLabelSelectionVisual();
        this.layer?.batchDraw();
      });

      group.add(labelGroup);
      this.layer!.add(group);
      this.printMapParticipantGroups.push(group);
      this.printMapLabelByParticipant.set(pid, labelGroup);
    });

    if (previouslySelectedPid != null && this.printMapLabelByParticipant.has(previouslySelectedPid)) {
      this.selectedPrintMapParticipantId.set(previouslySelectedPid);
    } else {
      this.selectedPrintMapParticipantId.set(null);
    }
    this.updatePrintMapLabelSelectionVisual();

    // Ensure all participant border groups render on top of sector groups
    this.printMapParticipantGroups.forEach(g => g.moveToTop());

    this.layer.batchDraw();
  }

  private initializeKonva() {
    if (!this.canvasContainer) {
      console.error('Canvas container not found, retrying...');
      setTimeout(() => this.initializeKonva(), 100);
      return;
    }

    if (this.konvaInitialized) {
      console.log('Konva already initialized');
      return;
    }

    // Ensure we have the latest container dimensions
    this.resizeCanvas();

    console.log('Initializing Konva stage with dimensions:', this.canvasWidth, 'x', this.canvasHeight);

    this.stage = new Konva.Stage({
      container: this.canvasContainer.nativeElement,
      width: this.canvasWidth,
      height: this.canvasHeight,
    });

    this.layer = new Konva.Layer();
    this.stage.add(this.layer);
    
    // Add invisible background rectangle to capture clicks on empty canvas
    const background = new Konva.Rect({
      x: 0,
      y: 0,
      width: this.canvasWidth,
      height: this.canvasHeight,
      fill: 'transparent',
      listening: true,
      name: 'canvas-background'
    });
    
    background.on('click', (e) => {
      e.cancelBubble = true;
      this.deselectAll();
    });
    
    this.layer.add(background);
    background.moveToBottom(); // Ensure it's always at the bottom
    
    // Add a separate layer for dragging operations to ensure visibility
    this.dragLayer = new Konva.Layer();
    this.stage.add(this.dragLayer);

    // Add keyboard event handling
    this.stage.on('keydown', (e) => {
      if (e.evt.key === 'Escape') {
        this.deselectAll();
      }
    });

    // Add canvas click handling for deselection
    this.stage.on('click', (e) => {
      // Only deselect if clicking on the stage itself (not on any shapes)
      if (e.target === this.stage) {
        this.deselectAll();
      }
    });

    this.konvaInitialized = true;
    console.log('Konva stage initialized successfully');
    
    // Fix cursor for preview mode
    if (this.mode === 'preview') {
      // Add CSS to force default cursor
      const style = document.createElement('style');
      style.textContent = `
        .preview-mode .konva-canvas,
        .preview-mode .konva-canvas *,
        .preview-mode canvas {
          cursor: default !important;
        }
      `;
      document.head.appendChild(style);
    }
    
    // Force another resize after initialization to ensure perfect fit
    setTimeout(() => {
      this.resizeCanvas();
    }, 100);

    // Trigger initial rendering if we already have sectors
    if (this.editableSectors().length > 0) {
      console.log('Rendering existing sectors on init');
      this.renderSectors();
    } else {
      console.log('No sectors to render on init');
      // No test sector in production
    }
    
    // Render grid if enabled
    if (this.showGrid()) {
      this.renderGrid();
    }

    // Apply any loaded zoom settings
    this.applyZoom();
  }
  private resizeCanvas() {

    // Update stage size if it exists
    if (this.stage) {
      this.stage.width(this.canvasWidth);
      this.stage.height(this.canvasHeight);

      // Update background rectangle size if it exists
      if (this.layer) {
        const background = this.layer.findOne('.canvas-background') as Konva.Rect;
        if (background) {
          background.width(this.canvasWidth);
          background.height(this.canvasHeight);
        }
      }

      this.stage.batchDraw();
    }


  }

  private readonly handleBeforeUnload = (event: BeforeUnloadEvent) => {
    if (this.hasAnyChanges()) {
      event.preventDefault();
      // Modern browsers will show their own dialog message
      return '';
    }
    return undefined;
  };

  private fetchVenue(id: number) {
    console.log('Fetching venue with ID:', id);
    this.loading.set(true);
    this.venueApi.getVenue(id).subscribe({
      next: (venue: Venue) => {
        console.log('Venue fetched successfully:', venue);
        this.venue.set(venue);
        this.initializeEditableSectors(venue);
        this.loading.set(false);
      },
      error: (err: any) => {
        console.error('Error fetching venue:', err);
        this.error.set(this.translate.instant('MESSAGES.LOAD_VENUE_FAILED'));
        this.loading.set(false);
        console.error('Error loading venue data:', err);
      }
    });
  }  private initializeEditableSectors(venue: Venue) {
    // Initialize canvas size from venue if available
    if (venue.size) {
      if (venue.size.width) this.baseCanvasWidth.set(venue.size.width);
      if (venue.size.height) this.baseCanvasHeight.set(venue.size.height);
      // Trigger resize to apply new dimensions
      this.canvasResizeSubject.next();
    }

    if (venue.sectors) {
      const editableSectors: EditableSector[] = venue.sectors.map(sector => {
      // Use existing position or calculate a default based on index
      // Capture a deep immutable snapshot of sectors so we can revert changes on cancel
      try {
        this.originalSectorsSnapshot = JSON.parse(JSON.stringify(venue.sectors || []));
      } catch (e) {
        this.originalSectorsSnapshot = (venue.sectors || []).map(s => ({ ...s }));
      }
      // Debug: log snapshot order numbers
      try {
        console.log('Captured originalSectorsSnapshot orders:', (this.originalSectorsSnapshot || []).map(s => ({ sectorId: s.sectorId, orderNumber: s.orderNumber })));
      } catch (e) { /* ignore */ }
      // Capture original order numbers for quick restore on cancel
      try {
        this.originalSectorOrderMap.clear();
        (venue.sectors || []).forEach(s => {
          if (s && typeof s.sectorId === 'number') this.originalSectorOrderMap.set(s.sectorId, s.orderNumber ?? null);
        });
      } catch (e) { /* ignore */ }
        const defaultPosition = sector.position ?? { 
          x: 100 + (Math.random() * 200), 
          y: 100 + (Math.random() * 200) 
        };
        
        console.log(`Initializing sector ${sector.name} at position:`, defaultPosition, 'rotation:', sector.rotation);
        
        return {
          ...sector,
          isSelected: false,
          isDragging: false,
          rotation: sector.rotation ?? 0,
          position: defaultPosition
        };
      });
      this.editableSectors.set(editableSectors);
      
      // Fix: Clear selection to avoid stale references to old sector objects (e.g. with ID -1)
      // This ensures that after a save (which triggers a re-fetch), we don't hold onto 
      // sectors with temporary IDs that would cause errors if acted upon.
      this.selectedSectors.set([]);
      this.selectedSector.set(null);
      
      this.markNeedsFullRender(); // Mark that full render is needed
    }
  }

  // Ensure proper z-index ordering: background -> grid -> sectors
  private fixLayerZOrder() {
    if (!this.layer) return;
    const background = this.layer.findOne('.canvas-background');
    if (background) background.moveToBottom();
    const gridLines = this.layer.find('.grid-line');
    gridLines.forEach(line => { if (background) line.moveUp(); });
    // We want small-sector external label hints (those that create an external bg rect)
    // to always appear above other sectors so they are never occluded. We mark such
    // groups with the attribute `hasExternalLabel` when building them.
    const withExternal: Konva.Group[] = [];
    const withoutExternal: Konva.Group[] = [];
    this.sectorGroups.forEach(group => {
      if (group.getAttr('hasExternalLabel')) {
        withExternal.push(group);
      } else {
        withoutExternal.push(group);
      }
    });

    // First ensure all non-external groups are ordered (relative order preserved),
    // then promote all external-label groups to the very top so their hints stay visible.
    withoutExternal.forEach(g => g.moveToTop());
    withExternal.forEach(g => g.moveToTop());

    // After promoting groups, individually promote the external label elements (leader/bg/text)
    // so they sit above any subsequently added overlay rectangles inside other groups.
    try {
      // Move leaders first (they should sit behind their backgrounds but above sector fills)
      withExternal.forEach(g => {
        const leader = g.findOne('.sector-label-leader');
        if (leader) leader.moveToTop();
      });
      // Then move backgrounds
      withExternal.forEach(g => {
        const bg = g.findOne('.sector-label-bg');
        if (bg) bg.moveToTop();
      });
      // Finally move the text nodes so they are on top of everything else
      withExternal.forEach(g => {
        g.find('Text').forEach(t => (t as Konva.Node).moveToTop());
      });
      // Also bring any reparented external label nodes (attr externalLabel) to top
      // We sort them by type to ensure valid layering: Leader < Bg < Text
      const externalNodes = this.layer?.find((n: any) => n.getAttr && n.getAttr('externalLabel')) ?? [];
      const leaders = externalNodes.filter((n: any) => n.hasName('sector-label-leader'));
      const bgs = externalNodes.filter((n: any) => n.hasName('sector-label-bg'));
      const texts = externalNodes.filter((n: any) => n instanceof Konva.Text);

      leaders.forEach(n => (n as Konva.Node).moveToTop());
      bgs.forEach(n => (n as Konva.Node).moveToTop());
      texts.forEach(n => (n as Konva.Node).moveToTop());
    } catch { /* ignore z-order promotion failures */ }

    // Fix for reservation modes: ensure internal labels stay above sector shapes
    // After moving groups to top, we need to ensure label groups within each sector
    // are positioned above the sector outlines/shapes
    try {
      this.sectorGroups.forEach(group => {
        const labelGroup = group.findOne('.sector-label-group') as Konva.Group;
        if (labelGroup && labelGroup.getParent() === group) {
          // This is an internal label (not reparented to layer)
          labelGroup.moveToTop();
        }
      });
    } catch { /* ignore internal label z-order failures */ }

    // Ensure tooltip is always at the absolute top if it exists
    if (this.seatTooltip) this.seatTooltip.moveToTop();

    // In print-map mode, ensure participant border groups stay on top of everything
    if (this.mode === 'print-map' && this.printMapParticipantGroups.length > 0) {
      this.printMapParticipantGroups.forEach(g => g.moveToTop());
    }
  }

  private renderGrid() {
    if (!this.layer) return;
    this.clearGrid();
    if (!this.showGrid()) return;

    // Use the current zoom level to calculate grid coverage
    const currentZoom = this.zoomLevel();
    const effectiveGridSize = this.gridSize / currentZoom;
    const gridWidth = this.baseCanvasWidth();
    const gridHeight = this.baseCanvasHeight();

    // Create vertical lines - use base canvas dimensions but adjust grid spacing for zoom
    for (let i = 0; i <= Math.ceil(gridWidth / effectiveGridSize); i++) {
      const line = new Konva.Line({
        points: [i * effectiveGridSize, 0, i * effectiveGridSize, gridHeight],
        stroke: '#ddd',
        strokeWidth: 1 / currentZoom, // Adjust stroke width for zoom
        opacity: 0.7,
        listening: false,
        name: 'grid-line'
      });
      this.layer.add(line);
    }

    // Create horizontal lines - use base canvas dimensions but adjust grid spacing for zoom
    for (let i = 0; i <= Math.ceil(gridHeight / effectiveGridSize); i++) {
      const line = new Konva.Line({
        points: [0, i * effectiveGridSize, gridWidth, i * effectiveGridSize],
        stroke: '#ddd',
        strokeWidth: 1 / currentZoom, // Adjust stroke width for zoom
        opacity: 0.7,
        listening: false,
        name: 'grid-line'
      });
      this.layer.add(line);
    }

    this.layer.batchDraw();

    this.fixLayerZOrder();
  }

  // Add new method to update seat visibility based on showSeats signal
  private updateSeatsVisibility(): void {
    const seatsVisible = this.showSeats();
    
    // Update sector outline/placeholder fills based on visibility
    this.sectorGroups.forEach((group) => {
        const sectorData = group.getAttr('sector');
        if (sectorData) {
             const outline = group.findOne('.sector-outline') as Konva.Shape;
             if (outline) {
                 const shouldUseTransparentFill = !seatsVisible && this.isReservationLike();
                 const fillColor = shouldUseTransparentFill ? this.withAlpha(this.getSectorColor(sectorData), 0.25) : this.getSectorColor(sectorData);
                 outline.fill(fillColor);
             }
             
             const placeholder = group.findOne('.sector-placeholder') as Konva.Shape;
             if (placeholder) {
                 const phFill = (!this.isReservationLike() || seatsVisible) ? this.getSectorColor(sectorData) : this.withAlpha(this.getSectorColor(sectorData), 0.25);
                 placeholder.fill(phFill);
             }
        }
    });

    // Iterate through all cached seats and update visibility
    this.sectorSeats.forEach((seats, sectorId) => {
        const group = this.sectorGroups.get(sectorId);
        seats.forEach(seat => {
            seat.visible(seatsVisible);
            // IMPORTANT: When seats become visible, ensure they're on top of labels
            // This ensures seats can receive mouse events for tooltips
            if (seatsVisible) {
              seat.moveToTop();
              
              // Ensure cross lines are also visible and on top if they exist
              if (group) {
                const crosses = this.seatCrosses.get(seat.getAttr('seatId'));
                const line1 = crosses?.[0];
                const line2 = crosses?.[1];
                
                if (line1) {
                    line1.visible(true);
                    line1.moveToTop();
                }
                if (line2) {
                    line2.visible(true);
                    line2.moveToTop();
                }

                // If seat is blocked but lines are missing (e.g. because seats were hidden when blocked), create them
                const pid = seat.getAttr('participantId');
                if (pid === this.BLOCKED_PARTICIPANT_ID && (!line1 || !line2)) {
                    this.updateSeatAppearance(seat, pid, group);
                }
              }
            } else {
              // Hide cross lines if seats are hidden
              if (group) {
                const crosses = this.seatCrosses.get(seat.getAttr('seatId'));
                const line1 = crosses?.[0];
                const line2 = crosses?.[1];
                
                if (line1) line1.visible(false);
                if (line2) line2.visible(false);
              }
            }
        });
    });

    // Ensure internal labels are on top of seats so they remain visible
    // When seats are visible, disable label listening so clicks pass through to seats
    this.sectorLabels.forEach((labels, sectorId) => {
        const group = this.sectorGroups.get(sectorId);
        if (group) {
             const isInternalName = labels.name.getParent() === group;
             const isInternalSeats = labels.seats.getParent() === group;
             
             if (isInternalName) {
                 if (seatsVisible) {
                     labels.name.moveToTop();
                     labels.name.listening(false);
                 } else {
                     labels.name.listening(true);
                 }
             }
             
             if (isInternalSeats) {
                 if (seatsVisible) {
                     labels.seats.moveToTop();
                     labels.seats.listening(false);
                 } else {
                     labels.seats.listening(true);
                 }
             }
        }
    });
    
    // Redraw the layer to apply visibility changes
    if (this.layer) {
  // If seats are visible now, remove any previously added allocation overlays
  if (seatsVisible) {
        try {
          this.sectorGroups.forEach(group => {
            try {
              const allocGroup = group.findOne('.sector-allocation-group') as Konva.Group;
              if (allocGroup) allocGroup.destroy();
            } catch (e) { /* ignore per-group errors */ }
            try {
              const allocRect = group.findOne('.sector-allocation-fill') as Konva.Rect;
              if (allocRect) allocRect.destroy();
            } catch (e) { /* ignore per-group errors */ }
          });
        } catch (e) {
          // ignore overlay cleanup errors
        }
      }

  // If seats became hidden again and we're in reservation modes, re-create overlays
  if (!seatsVisible && (this.mode === 'reservation-preview' || this.mode === 'reservation')) {
        try {
          // Create lightweight overlays only (don't fully re-render sectors) to avoid
          // long-running operations during zoom. This updates allocation fills only.
          this.createAllocationOverlays();
        } catch (e) {
          console.error('Failed to create allocation overlays', e);
        }
      }

      this.layer.batchDraw();
    }
  }
  
  // Create or ensure the seat tooltip exists
  private ensureSeatTooltip() {
    if (!this.layer) return;
    if (!this.seatTooltip) {
      this.seatTooltip = new Konva.Label({
        listening: false
      });
      this.seatTooltip.add(new Konva.Tag({
        fill: 'rgba(0, 0, 0, 0.75)',
        pointerDirection: 'down',
        pointerWidth: 8,
        pointerHeight: 6,
        lineJoin: 'round',
        cornerRadius: 4,
        shadowColor: '#000',
        shadowBlur: 4,
        shadowOffset: { x: 2, y: 2 },
        shadowOpacity: 0.3
      }));
      this.seatTooltip.add(new Konva.Text({
        text: '',
        fontSize: 12,
        padding: 6,
        fill: '#fff',
        fontFamily: 'Roboto, Arial, sans-serif'
      }));
      this.layer.add(this.seatTooltip);
      this.seatTooltip.visible(false);
      
      // Ensure tooltip is always on top of all other elements
      this.seatTooltip.moveToTop();
    }
  }

  private clearGrid() {
    if (!this.layer) return;
    
    const gridLines = this.layer.find('.grid-line');
    gridLines.forEach(line => line.destroy());
    this.layer.batchDraw();
  }
  private renderSectors() {
    if (!this.layer) {
      return;
    }

    const currentSectors = this.editableSectors();
    const existingSectorIds = new Set(Array.from(this.sectorGroups.keys()));
    const newSectorIds = new Set(currentSectors.map(s => s.sectorId!));

    // Remove sectors that no longer exist
    for (const sectorId of existingSectorIds) {
      if (!newSectorIds.has(sectorId)) {
        this.removeSector(sectorId);
      }
    }

    // Add or update sectors
    currentSectors.forEach(sector => {
      const sectorId = sector.sectorId!;
      
      // IMPORTANT FIX: Always recreate the group when selection state changes
      const existingGroup = this.sectorGroups.get(sectorId);
      if (existingGroup) {
        // Check if we need to recreate due to selection change
        const existingSector = existingGroup.getAttr('sector');
        const selectionChanged = existingSector?.isSelected !== sector.isSelected;
        
        if (selectionChanged) {
          // CLEANUP: remove any external label nodes that were re-parented to the layer
          // for this sector (they persist after group.destroy otherwise and keep showing)
          try { this.removeExternalLabelNodesForSector(sectorId); } catch { /* ignore */ }
          existingGroup.destroy();
          this.sectorGroups.delete(sectorId);
          // IMPORTANT: also clear cached Konva objects so they are rebuilt for new group
          this.removeSeatsFromIndex(sectorId);
          this.sectorSeats.delete(sectorId);
          this.sectorOutlines.delete(sectorId);
          this.sectorLabels.delete(sectorId);
          const group = this.createSectorGroup(sector);
          if (group) {
            this.sectorGroups.set(sectorId, group);
          }
        }
      } else if (!this.sectorGroups.has(sectorId)) {
        // Create new sector
        const group = this.createSectorGroup(sector);
        if (group) {
          this.sectorGroups.set(sectorId, group);
        }
      }
      // Note: We don't need to update existing sectors here as they're handled by cached objects
    });

    // Ensure proper z-index ordering: background -> grid -> sectors
    this.fixLayerZOrder();
    
    // Update seat tooltip handlers for all seats
    this.updateSeatTooltipHandlers();
  // Re-apply seat visibility rule in case of group recreation
  this.updateSeatsVisibility();

  // Force a pass to reposition any external labels (small-sector hints) so
  // they appear correctly immediately after (re)creation at current zoom.
  try { this.repositionExternalLabels(); } catch { /* ignore */ }
    
    // FIX: Re-apply reservations if in reservation-preview mode
    // This ensures that if sectors are re-rendered (e.g. on init or settings change),
    // the reservations (including blocked seats) are visible.
    if ((this.mode === 'reservation-preview' || this.mode === 'print-map') && this.reservationData.length > 0) {
       this.applyReservationsToSeats();
    }

    // Single draw call at the end - like KonvaTest
    this.layer.batchDraw();
  }

  // Recompute absolute positions for all external (reparented) sector label nodes.
  // This ensures correct initial placement at non-100% zoom right after selection
  // or re-render, without waiting for a drag event.
  private repositionExternalLabels(): void {
    if (!this.layer) return;
    try {
      this.sectorGroups.forEach(group => {
        if (group.getAttr && group.getAttr('hasExternalLabel')) {
          const fn = group.getAttr('_updateExternalPositions');
            if (typeof fn === 'function') {
              try { fn(); } catch { /* per-group ignore */ }
            }
        }
      });
      this.layer.batchDraw();
    } catch { /* ignore overall */ }
  }

  private removeSector(sectorId: number) {
    const group = this.sectorGroups.get(sectorId);
    // Remove any external label nodes that were reparented to the layer
    try { this.removeExternalLabelNodesForSector(sectorId); } catch { /* ignore */ }
    if (group) {
      group.destroy();
      this.sectorGroups.delete(sectorId);
    }

    // Clean up cached objects
    this.removeSeatsFromIndex(sectorId);
    this.sectorSeats.delete(sectorId);
    this.sectorOutlines.delete(sectorId);
    this.sectorLabels.delete(sectorId);
    // Redraw layer to remove remnants immediately
    try { this.layer?.batchDraw(); } catch { /* ignore */ }
  }

  private removeSeatsFromIndex(sectorId: number): void {
    for (const seat of this.sectorSeats.get(sectorId) ?? []) {
      const seatId = seat.getAttr('seatId') as number | undefined;
      if (seatId != null && this.seatsById.get(seatId) === seat) {
        this.seatsById.delete(seatId);
      }
      if (seatId != null) {
        const crosses = this.seatCrosses.get(seatId);
        crosses?.forEach(line => line.destroy());
        this.seatCrosses.delete(seatId);
      }
    }
  }

  private createSectorGroup(sector: EditableSector): Konva.Group | null {
    if (!this.layer) return null;

    const group = new Konva.Group({
      x: sector.position?.x ?? 100,
      y: sector.position?.y ?? 100,
      rotation: sector.rotation || 0,
      draggable: false, // Only enable dragging when LMB is held
      dragBoundFunc: (pos) => {
        const step = this.snapStep();
        if (step > 0) {
          return {
            x: Math.round(pos.x / step) * step,
            y: Math.round(pos.y / step) * step
          };
        }
        return pos;
      },
      // Store the sector data including selection state for comparison later
      sector: {
        sectorId: sector.sectorId,
        isSelected: sector.isSelected
      }
    });

    // Enable dragging only while LMB is pressed (mousedown), disable on mouseup/dragend
    // In label mode, disable sector dragging
    group.on('mousedown', (e) => {
      if (this.mode === 'edit' && e.evt.button === 0 && this.editMode() === 'sectors') {
        group.draggable(true);
      }
    });
    group.on('mouseup', () => {
      group.draggable(false);
    });
    group.on('dragend', () => {
      group.draggable(false);
    });
    group.on('dragstart', () => {
      this.onSectorDragStart(sector);
    });

    // Extracted sector shape drawing logic
    this.drawSectorShape(group, sector);

    // Add to layer
    this.layer.add(group);
    return group;
  }

  // Extracted: Draw the sector shape, outline, seats, labels, and selection indicators
  private drawSectorShape(group: Konva.Group, sector: EditableSector) {
    // --- Dynamic sector shape based on seats layout ---
    // Use smaller scale for venue overview - seats should appear smaller
    const seatRadius = this.getSeatRenderRadius(); // Slightly smaller in print-map mode
    const seatSpacing = 2; // Reduced from 6 to 2 for overview
    let seatPositions: {x: number, y: number, seatId?: number, seatRowId?: number}[] = [];
    let maxRowLength = 0;
    let totalRows = 0;
    if (sector.rows && Array.isArray(sector.rows)) {
      totalRows = sector.rows.length;
      sector.rows.forEach((row, rowIdx) => {
        if (row.seats && Array.isArray(row.seats)) {
          maxRowLength = Math.max(maxRowLength, row.seats.length);
          row.seats.forEach((seat, seatIdx) => {
            // Scale factor for venue overview - make sectors smaller to see more
            const scaleFactor = 0.4;
            
            // Use explicit seat position if available, otherwise fallback to calculated
            if (seat.position && typeof seat.position.x === 'number' && typeof seat.position.y === 'number') {
              seatPositions.push({ 
                x: seat.position.x * scaleFactor, 
                y: seat.position.y * scaleFactor,
                seatId: seat.seatId,
                seatRowId: row.seatRowId
              });
            } else if (row.seats) {
              // Fallback: calculate position as before but scaled down
              const rowY = rowIdx * (seatRadius * 2 + seatSpacing) * scaleFactor;
              const rowOffset = (maxRowLength - row.seats.length) * (seatRadius + seatSpacing/2) * scaleFactor;
              const x = (seatIdx * (seatRadius * 2 + seatSpacing) + rowOffset) * scaleFactor;
              const y = rowY;
              seatPositions.push({x, y, seatId: seat.seatId, seatRowId: row.seatRowId});
            }
          });
        }
      });
      // Normalize and flip Y only if the majority of Y values are negative (i.e., sector defined upwards)
      if (seatPositions.length > 0) {
        const negativeYCount = seatPositions.filter(p => p.y < 0).length;
        const positiveYCount = seatPositions.filter(p => p.y > 0).length;
        if (negativeYCount > positiveYCount) {
          // Flip Y so that the largest Y (top row) is at 0 and rows increase downward
          const minY = Math.min(...seatPositions.map(p => p.y));
          const maxY = Math.max(...seatPositions.map(p => p.y));
          seatPositions = seatPositions.map(p => ({ x: p.x, y: maxY - p.y, seatId: p.seatId, seatRowId: p.seatRowId }));
        }
        // else: do not flip, keep as is
      }
    }

    // Draw sector outline (convex hull of seat positions) - must be listening for clicks
    let outline: Konva.Line | Konva.Rect | null = null;
    if (seatPositions.length > 0) {
      const hull = this.getConvexHull(seatPositions);
      const strokeColor = this.getSectorStrokeColor(sector);
      // When seats are hidden (zoomed out) and we're in a reservation-like view
      // we want allocation overlays to be visible through the sector fill.
      // Otherwise prefer a solid fill so unselected sectors are clearly visible.
      const seatsVisibleLocal = this.showSeats();
      const shouldUseTransparentFill = !seatsVisibleLocal && this.isReservationLike();
      const fillColor = shouldUseTransparentFill ? this.withAlpha(this.getSectorColor(sector), 0.25) : this.getSectorColor(sector);

      // Small uniform margin around seat centres (seat radius + a few px)
      const outlineMargin = seatRadius + 4;

      let outlinePoints: number[];

      if (hull.length > 2) {
        // Multi-row sector: inflate the convex hull using proper edge-normal offsetting.
        // For each vertex, compute the outward bisector of its two adjacent edge normals
        // and push the vertex along that bisector so that the perpendicular distance to
        // each adjacent offset edge equals outlineMargin.  This gives a uniform margin on
        // every side regardless of the polygon aspect ratio.
        const n = hull.length;

        // Determine polygon orientation via signed area (in screen coords Y-down)
        let signedArea = 0;
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n;
          signedArea += hull[i].x * hull[j].y - hull[j].x * hull[i].y;
        }
        const cwSign = signedArea > 0 ? 1 : -1; // +1 = CW in screen coords

        // Outward unit normal for each edge (hull[i] → hull[i+1])
        const edgeNormals: {x: number, y: number}[] = [];
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n;
          const dx = hull[j].x - hull[i].x;
          const dy = hull[j].y - hull[i].y;
          const len = Math.sqrt(dx * dx + dy * dy) || 1;
          // Right-hand normal of (dx,dy) is (dy,-dx); outward for CW polygon
          edgeNormals.push({ x: cwSign * dy / len, y: -cwSign * dx / len });
        }

        // Offset each vertex: push it along the bisector of its two adjacent edge normals
        // by the amount that ensures a perpendicular distance of outlineMargin from both edges.
        // Formula: offset_vector = outlineMargin * (n1 + n2) / (1 + dot(n1, n2))
        outlinePoints = hull.flatMap((p, i) => {
          const prevI = (i - 1 + n) % n;
          const n1 = edgeNormals[prevI]; // normal of incoming edge
          const n2 = edgeNormals[i];     // normal of outgoing edge
          const dotN = n1.x * n2.x + n1.y * n2.y;
          const denom = Math.max(0.1, 1 + dotN); // guard against near-antiparallel edges
          const scale = outlineMargin / denom;
          return [p.x + (n1.x + n2.x) * scale, p.y + (n1.y + n2.y) * scale];
        });
      } else {
        // Degenerate case – all seats are collinear (single row or column).
        // Build a thin oriented rectangle polygon that follows the row direction.
        const xs = seatPositions.map(p => p.x);
        const ys = seatPositions.map(p => p.y);
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs);
        const minY = Math.min(...ys);
        const maxY = Math.max(...ys);

        // Direction vector of the row
        const rowDx = maxX - minX;
        const rowDy = maxY - minY;
        const rowLen = Math.sqrt(rowDx * rowDx + rowDy * rowDy) || 1;
        // Unit tangent (along the row) and unit normal (perpendicular)
        const tx = rowDx / rowLen;
        const ty = rowDy / rowLen;
        const nx = -ty;
        const ny = tx;

        // Corners of the oriented bounding rectangle + margin
        const p0x = minX - tx * outlineMargin - nx * outlineMargin;
        const p0y = minY - ty * outlineMargin - ny * outlineMargin;
        const p1x = maxX + tx * outlineMargin - nx * outlineMargin;
        const p1y = maxY + ty * outlineMargin - ny * outlineMargin;
        const p2x = maxX + tx * outlineMargin + nx * outlineMargin;
        const p2y = maxY + ty * outlineMargin + ny * outlineMargin;
        const p3x = minX - tx * outlineMargin + nx * outlineMargin;
        const p3y = minY - ty * outlineMargin + ny * outlineMargin;
        outlinePoints = [p0x, p0y, p1x, p1y, p2x, p2y, p3x, p3y];
      }

      outline = new Konva.Line({
        points: outlinePoints,
        closed: true,
        stroke: strokeColor,
        strokeWidth: sector.isSelected ? 3 : 2,
        fill: fillColor,
        shadowColor: undefined,
        shadowBlur: 0,
        shadowOffsetX: 0,
        shadowOffsetY: 0,
        name: 'sector-outline',
        listening: true
      });

      if (outline) {
        // Attach common handlers for both Line and Rect
        outline.on('click', (e) => {
          e.cancelBubble = true;
          this.onSectorRectClick(sector, e);
        });
        outline.on('mouseenter', () => {
          if (this.mode === 'edit') {
            this.stage!.container().style.cursor = 'grab';
          }
        });
        outline.on('mouseleave', () => {
          this.stage!.container().style.cursor = 'default';
        });
        group.add(outline);
        outline.moveToBottom();
      }
    }

    // Add selection indicators if selected
  // In label mode, don't show selection indicators on sectors
  if (sector.isSelected && this.editMode() !== 'labels') this.addSelectionIndicators(group);

    // Calculate bounding box width for label centering - ensure labels are visible even at smaller scale
  let labelWidth = 140; // Increased from 120 for better visibility
  let minX = 0, maxX = 0, minY = 0, maxY = 0;
    if (seatPositions.length > 0) {
      minX = Math.min(...seatPositions.map(p => p.x));
      maxX = Math.max(...seatPositions.map(p => p.x));
  minY = Math.min(...seatPositions.map(p => p.y));
  maxY = Math.max(...seatPositions.map(p => p.y));
      labelWidth = Math.max(100, maxX - minX + seatRadius * 4); // Ensure minimum readable width
    }

    // Calculate centroid for label placement inside the sector
    let centroidX = 0, centroidY = 0;
    if (seatPositions.length > 0) {
      // Use convex hull if available for more accurate center
      let hull = seatPositions;
      if (seatPositions.length > 2) {
        hull = this.getConvexHull(seatPositions);
      }
      const n = hull.length;
      let area = 0, cx = 0, cy = 0;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const cross = hull[i].x * hull[j].y - hull[j].x * hull[i].y;
        area += cross;
        cx += (hull[i].x + hull[j].x) * cross;
        cy += (hull[i].y + hull[j].y) * cross;
      }
      area = area / 2;
      if (Math.abs(area) > 1e-7) {
        centroidX = cx / (6 * area);
        centroidY = cy / (6 * area);
      } else {
        // Fallback to average
        centroidX = hull.reduce((sum, p) => sum + p.x, 0) / n;
        centroidY = hull.reduce((sum, p) => sum + p.y, 0) / n;
      }
    }

    // Small-sector placeholder: ensure sectors with 1-2 seats are visible and clickable
    // (because convex-hull outline requires >=3 points and labels may be hidden for very small sectors)
  if (seatPositions.length > 0 && seatPositions.length <= 2) {
      try {
        // compute bbox to size the placeholder reasonably
        const pxMin = Math.min(...seatPositions.map(p => p.x));
        const pxMax = Math.max(...seatPositions.map(p => p.x));
        const pyMin = Math.min(...seatPositions.map(p => p.y));
        const pyMax = Math.max(...seatPositions.map(p => p.y));
        const bboxW = Math.max(4, pxMax - pxMin);
        const bboxH = Math.max(4, pyMax - pyMin);

        // Dynamic sizing tuned for miniature sectors:
        //  - 1 seat: small rounded square (18x18)
        //  - 2 seats: width/height derived from actual seat spread + tight padding
        // Goal: visually proportional to 3–4 seat triangles/squares without dominating.
        const isSingle = seatPositions.length === 1;
        const PAD_X_BASE = 6;
        const PAD_Y_BASE = 5;
        const dx = seatPositions.length === 2 ? Math.abs(seatPositions[0].x - seatPositions[1].x) : 0;
        const dy = seatPositions.length === 2 ? Math.abs(seatPositions[0].y - seatPositions[1].y) : 0;
        // Additional stretch to accommodate diagonal arrangement but keep compact
        const spreadW = Math.max(bboxW, dx);
        const spreadH = Math.max(bboxH, dy);
        const PAD_X = isSingle ? 5 : PAD_X_BASE;
        const PAD_Y = isSingle ? 5 : PAD_Y_BASE;
        const minSize = 16; // minimum side
        const maxW = 54; // tighter upper bound
        const maxH = 44;
        let width = isSingle ? 18 : spreadW + PAD_X * 2;
        let height = isSingle ? 18 : spreadH + PAD_Y * 2;
        width = Math.min(maxW, Math.max(minSize, width));
        height = Math.min(maxH, Math.max(minSize, height));
        // If two seats are nearly collinear horizontally or vertically, compress the orthogonal dimension
        if (!isSingle && seatPositions.length === 2) {
          if (dx > dy * 1.6) {
            // Mostly horizontal line of 2 seats: shrink height
            height = Math.max(minSize, Math.min(height, 20));
          } else if (dy > dx * 1.6) {
            // Mostly vertical line of 2 seats: shrink width
            width = Math.max(minSize, Math.min(width, 20));
          }
        }

  const placeholder = new Konva.Rect({
          x: centroidX - width / 2,
          y: centroidY - height / 2,
          width: width,
          height: height,
          // Slightly lighter fill than larger sectors to reduce visual weight.
          // Use a semi-transparent fill only when seats are hidden in reservation-like views
          // so allocation overlays remain visible. Otherwise use solid background color.
          fill: (!this.isReservationLike() || this.showSeats()) ? this.getSectorColor(sector) : this.withAlpha(this.getSectorColor(sector), 0.25),
          stroke: this.getSectorStrokeColor(sector),
          strokeWidth: sector.isSelected ? 3 : 2,
          cornerRadius: Math.min(8, Math.round(Math.min(width, height) / 6)),
          name: 'sector-placeholder',
          listening: true
        });

        // Interactions: click/hover should behave like the outline
        placeholder.on('click', (e) => {
          e.cancelBubble = true;
          this.onSectorRectClick(sector, e);
        });
        placeholder.on('mouseenter', () => {
          if (this.mode === 'edit') this.stage!.container().style.cursor = 'grab';
        });
        placeholder.on('mouseleave', () => {
          this.stage!.container().style.cursor = 'default';
        });

        group.add(placeholder);
        // keep placeholder behind labels but above seat fills
        placeholder.moveToBottom();
      } catch (e) {
        // non-fatal
      }
    }

  // Add sector name and seat count labels inside the sector - maintain readable size
    // Build display name with order number if defined and enabled
    const showOrder = this.showOrders() && (sector.orderNumber != null && sector.orderNumber > 0);
    const displayName = showOrder
      ? `${sector.orderNumber}. ${sector.name ?? 'Unnamed Sector'}`
      : (sector.name ?? 'Unnamed Sector');
    
    // Apply label position offset if defined (relative to centroid)
    const labelOffsetX = (sector.labelPosition?.x ?? 0);
    const labelOffsetY = (sector.labelPosition?.y ?? 0);
    const labelRotation = sector.labelRotation ?? 0;
    const labelFontSize = sector.labelFontSize ?? 16;
    
    // Create a label group to rotate both labels together
    const labelGroup = new Konva.Group({
      x: centroidX + labelOffsetX,
      y: centroidY + labelOffsetY,
      rotation: labelRotation,
      name: 'sector-label-group',
      draggable: this.editMode() === 'labels'
    });
    
    const nameText = new Konva.Text({
      text: displayName,
      x: -(labelWidth / 2), // Relative to label group center
      y: -20, // Slightly above center
      width: labelWidth,
      align: 'center',
      fontSize: labelFontSize,
      fill: (sector.isSelected && this.editMode() === 'labels') ? 'rgba(33,150,243,1)' : 'rgba(0,0,0,0.85)',
      shadowColor: undefined,
      shadowBlur: 0,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      shadowOpacity: 0,
      fontStyle: 'bold',
      listening: true,
      name: 'sector-name-label'
    });

    // Add click handler to label group
    labelGroup.on('click', (e) => {
      e.cancelBubble = true;
      if (this.editMode() === 'labels') {
        this.selectSectorForLabelEdit(sector, e);
      } else {
        this.onSectorRectClick(sector, e);
      }
    });
    
    labelGroup.on('mouseenter', () => {
      if (this.mode === 'edit') {
        this.stage!.container().style.cursor = this.editMode() === 'labels' ? 'move' : 'grab';
      }
    });
    
    labelGroup.on('mouseleave', () => {
      this.stage!.container().style.cursor = 'default';
    });
    
    // Store original position for calculating offset
    labelGroup.setAttr('originalX', centroidX);
    labelGroup.setAttr('originalY', centroidY);
    labelGroup.setAttr('centroidX', centroidX);
    labelGroup.setAttr('centroidY', centroidY);
    
    if (this.editMode() === 'labels') {
      labelGroup.on('dragmove', () => {
        const originalX = labelGroup.getAttr('originalX') ?? centroidX;
        const originalY = labelGroup.getAttr('originalY') ?? centroidY;
        const offsetX = labelGroup.x() - originalX;
        const offsetY = labelGroup.y() - originalY;
        
        // Update sector's labelPosition
        const sectors = this.editableSectors();
        const updatedSectors = sectors.map(s => {
          if (s.sectorId === sector.sectorId) {
            return { ...s, labelPosition: { x: offsetX, y: offsetY } };
          }
          return s;
        });
        this.editableSectors.set(updatedSectors);
      });
      
      labelGroup.on('dragend', () => {
        this.hasChanges.set(true);
        this.cdr.detectChanges();
      });
    }

    labelGroup.add(nameText);

    // Compute total seat IDs for this sector when possible
    let sectorSeatIds: number[] = [];
    if (sector.rows && Array.isArray(sector.rows)) {
      sector.rows.forEach(row => {
        if (row.seats && Array.isArray(row.seats)) {
          row.seats.forEach(s => { if (s && typeof s.seatId === 'number') sectorSeatIds.push(s.seatId); });
        }
      });
    }

    // If we could not enumerate seatIds, fall back to numberOfSeats
    const totalSeatsForLabel = sectorSeatIds.length > 0 ? sectorSeatIds.length : (sector.numberOfSeats ?? 0);

    // For reservation-like modes show allocated/total, otherwise show total only
    const seatsLabel = this.translate.instant('VENUES.COMMON.SEATS');
    let seatsLabelText = `${seatsLabel}: ${totalSeatsForLabel}`;
    let blockedLabelText = '';
    if (this.isReservationLike()) {
      const stats = this.computeSeatStats(sectorSeatIds);
      seatsLabelText = `${seatsLabel}: ${stats.allocated - stats.blocked} / ${totalSeatsForLabel - stats.blocked}`;
      if (stats.blocked > 0) {
        const blockedLabel = this.translate.instant('VENUES.MAP.BLOCKED').toLowerCase();
        blockedLabelText = `${stats.blocked} ${blockedLabel}`;
      }
    }

    const seatsText = new Konva.Text({
      text: seatsLabelText,
      x: -(labelWidth / 2), // Relative to label group center
      y: 4, // Below name text
      width: labelWidth,
      align: 'center',
      fontSize: labelFontSize, // Use sector's font size instead of fixed 14
      fill: (sector.isSelected && this.editMode() === 'labels') ? 'rgba(33,150,243,0.9)' : 'rgba(0,0,0,0.7)',
      shadowColor: undefined,
      shadowBlur: 0,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      shadowOpacity: 0,
      opacity: 0.95,
      listening: true,
      name: 'sector-seats-label'
    });

    labelGroup.add(seatsText);

    const blockedText = new Konva.Text({
      text: blockedLabelText,
      x: -(labelWidth / 2), // Relative to label group center
      y: 20, // Below seats label
      width: labelWidth,
      align: 'center',
      fontSize: 11,
      fill: 'rgba(0,0,0,0.7)',
      listening: false,
      visible: blockedLabelText !== ''
    });
    
    labelGroup.add(blockedText);
    
    // Add the label group to the sector group
    group.add(labelGroup);
    let bgRect: Konva.Rect | undefined;
    // If the sector is very small, hide labels by default to avoid overlap/noise.
    // Reveal labels on hover or when the sector is selected so they remain accessible.
    try {
      const bboxWidth = (seatPositions.length > 0) ? (maxX - minX) : 0;
      const bboxHeight = (seatPositions.length > 0) ? (maxY - minY) : 0;
      const SMALL_WIDTH_PX = 120; // threshold width under which labels are hidden
      const SMALL_HEIGHT_PX = 60; // threshold height under which labels are hidden
      const isSmallSector = (seatPositions.length > 0) && (bboxWidth < SMALL_WIDTH_PX || bboxHeight < SMALL_HEIGHT_PX);

  const mode = this.sectorLabelMode();
  const showBubble = (mode === 'auto' && isSmallSector) || mode === 'none' || mode === 'name';

  if (showBubble) {
        // For very small sectors place the labels outside the sector to avoid
        // overlapping the shape. Add a small leader line and a subtle background
        // rectangle behind the texts so they remain readable.
        // Also used for 'none' mode (bubble with name+seats) and 'name' mode (bubble with seats only).
  // Base margin placing external label bubble away from sector edge.
  // Slightly increased to avoid the bubble visually touching the shape.
  const OUTER_LABEL_MARGIN = 22; // increased base gap for non-rotated small sectors
  const includeNameInBubble = mode !== 'name';
        try {

          // Position labels to the right of the sector bounding box by default
          const outsideX = maxX + OUTER_LABEL_MARGIN;
          const outsideY = centroidY - 10;
          let currentY = outsideY;

          if (includeNameInBubble) {
            // Reset font size to defaults for external bubble (don't use sector.labelFontSize)
            nameText.fontSize(16);
            nameText.x(outsideX);
            nameText.y(currentY);
            // Adjust width so the text wraps if needed but keep compact
            nameText.width(Math.max(labelWidth, 80));
            currentY += nameText.height() + 6;
          }

          seatsText.fontSize(14);
          blockedText.fontSize(11); // Ensure consistent default for blocked text

          seatsText.x(outsideX);
          seatsText.y(currentY);
          seatsText.width(Math.max(labelWidth, 80));
          
          currentY += seatsText.height();
          if (blockedLabelText !== '') {
             currentY += 2; // gap before blocked text
          }

          blockedText.x(outsideX);
          blockedText.y(currentY);
          blockedText.width(Math.max(labelWidth, 80));

          // Create a small background rect to improve contrast
          const bgPadding = 6;
          let contentWidths = [seatsText.width(), blockedText.width()];
          if (includeNameInBubble) contentWidths.push(nameText.width());
          const bgWidth = Math.max(...contentWidths) + bgPadding * 2;
          
          let bgHeight = (currentY + (blockedLabelText !== '' ? blockedText.height() : 0)) - outsideY + bgPadding * 2;

          bgRect = new Konva.Rect({
            x: outsideX - bgPadding,
            y: outsideY - bgPadding,
            width: bgWidth,
            height: bgHeight,
            fill: 'rgba(255,255,255,0.92)',
            stroke: 'rgba(0,0,0,0.08)',
            cornerRadius: 6,
            listening: false,
            name: 'sector-label-bg'
          });

          // Leader line from centroid to label background
          const leader = new Konva.Line({
            points: [centroidX, centroidY, outsideX - 6, outsideY + bgHeight / 2],
            stroke: 'rgba(0,0,0,0.35)',
            strokeWidth: 1,
            lineCap: 'round',
            lineJoin: 'round',
            listening: false,
            dash: [4, 4],
            name: 'sector-label-leader'
          });

          // Add background and leader behind the texts
          group.add(bgRect);
          group.add(leader);
          // Mark group so z-order logic can keep these labels unobstructed
          try { group.setAttr('hasExternalLabel', true); } catch { /* ignore */ }
          // Reparent label nodes to layer (absolute positioning) so other sector shapes never cover them
          try {
            if (this.layer) {
              // hoisted placeholder so event handlers below can call updatePositions()
              let updatePositions: () => void = () => {};
              const externalNodes = [bgRect, leader, seatsText, blockedText];
              if (includeNameInBubble) externalNodes.push(nameText);
              
              const originalLocals: Array<{node: Konva.Node, x: number, y: number}> = [];
              externalNodes.forEach(n => {
                // Store local coordinates before conversion
                originalLocals.push({ node: n, x: n.x(), y: n.y() });
              });
              // Update absolute positions of external label nodes.
              // For regular nodes we simply transform their stored local x/y.
              // For the leader line we must also transform each point pair so the
              // dashed connector remains anchored correctly when the sector rotates.
              updatePositions = () => {
                const t = group.getAbsoluteTransform().copy();
                const zoom = this.zoomLevel();
                originalLocals.forEach(rec => {
                  if ((rec.node as any).hasName && (rec.node as any).hasName('sector-label-leader')) {
                    const line = rec.node as Konva.Line;
                    // Preserve original points (in group-local coordinates) once
                    let basePoints: number[] = (line as any)._originalPoints;
                    if (!basePoints) {
                      basePoints = line.points().slice();
                      (line as any)._originalPoints = basePoints.slice();
                    }
                    const absPoints: number[] = [];
                    for (let i = 0; i < basePoints.length; i += 2) {
                      const pt = t.point({ x: basePoints[i], y: basePoints[i + 1] });
                      // convert from scaled (stage) coords to unscaled layer coords
                      absPoints.push(pt.x / zoom, pt.y / zoom);
                    }
                    // When using absolute points we keep line at (0,0)
                    line.points(absPoints);
                    line.position({ x: 0, y: 0 });
                  } else {
                    const p = t.point({ x: rec.x, y: rec.y });
                    // account for stage zoom when assigning absolute positions on the layer
                    rec.node.x(p.x / zoom);
                    rec.node.y(p.y / zoom);
                  }
                });
                // For rotated sectors we reposition external labels using the rotated
                // bounding box so name/seats texts never overlap. This overrides the
                // simple transform above only for text/background/leader.
                try {
                  const rotation = group.rotation() || 0;
                  // ALWAYS execute dynamic positioning logic (recalculating stack height)
                  // even if not rotated. This ensures that dynamic content changes (like "blocked" text
                  // appearing/disappearing) correctly resize the bubble.
                  if (true) {
                    // Compute rotated bounding box corners
                    const corners = [
                      { x: minX, y: minY },
                      { x: maxX, y: minY },
                      { x: maxX, y: maxY },
                      { x: minX, y: maxY }
                    ].map(c => t.point(c));
                    const absMinX = Math.min(...corners.map(c => c.x));
                    const absMaxX = Math.max(...corners.map(c => c.x));
                    const absMinY = Math.min(...corners.map(c => c.y));
                    const absMaxY = Math.max(...corners.map(c => c.y));
                    const absCentroid = t.point({ x: centroidX, y: centroidY });
                    // convert scaled absolute values back to unscaled layer coordinates
                    const absMinX_u = absMinX / zoom;
                    const absMaxX_u = absMaxX / zoom;
                    const absMinY_u = absMinY / zoom;
                    const absMaxY_u = absMaxY / zoom;
                    const absCentroid_u = { x: absCentroid.x / zoom, y: absCentroid.y / zoom };
                    // Dynamic horizontal offset based on label width to avoid crowding
                    const baseLabelWidth = Math.max(
                        includeNameInBubble ? nameText.width() : 0, 
                        seatsText.width(),
                        blockedText.text() !== '' ? blockedText.width() : 0
                    );
                    const dynamicMargin = Math.max(22, Math.min(48, baseLabelWidth / 3));
                    const MIN_GAP = 20; // absolute minimum clear space

                    // Determine horizontal position: default right, but flip left if close to right edge
                    const bgPad = 6;
                    const estimatedBgW = baseLabelWidth + bgPad * 2;
                    const canvasW = this.baseCanvasWidth();
                    let isOnRight = (absMaxX_u + dynamicMargin + estimatedBgW) <= canvasW;
                    
                    let labelX = isOnRight ? (absMaxX_u + dynamicMargin) : (absMinX_u - dynamicMargin - estimatedBgW + bgPad);

                    // Align vertically centered to sector
                    const nameHeight = includeNameInBubble ? nameText.height() : 0;
                    const seatsHeight = seatsText.height();
                    const blockedHeight = blockedText.text() !== '' ? blockedText.height() : 0;
                    const gap1 = includeNameInBubble ? 6 : 0;
                    const gap2 = blockedHeight > 0 ? 2 : 0;

                    const totalLabelHeight = nameHeight + gap1 + seatsHeight + gap2 + blockedHeight;
                    const startY = (absMinY_u + absMaxY_u) / 2 - totalLabelHeight / 2;
                    
                    if (includeNameInBubble) {
                        nameText.position({ x: labelX, y: startY });
                    }
                    seatsText.position({ x: labelX, y: startY + nameHeight + gap1 });
                    if (blockedHeight > 0) {
                        blockedText.position({ x: labelX, y: startY + nameHeight + gap1 + seatsHeight + gap2 });
                    }
                    
                    // Resize background to fit (bgRect may be undefined if block changed)
                    const bg = group.getStage()?.findOne((n: any) => n === bgRect) ? bgRect : bgRect; // keep ref
                    if (bgRect) {
                      const bgW = Math.max(
                          includeNameInBubble ? nameText.width() : 0, 
                          seatsText.width(),
                          blockedText.text() !== '' ? blockedText.width() : 0
                      ) + bgPad * 2;
                      const bgH = totalLabelHeight + bgPad * 2 + 4;
                      let bgX = labelX - bgPad;
                      
                      if (isOnRight) {
                        const currentGap = bgX - absMaxX_u; // space from sector bbox to bubble (unscaled)
                        if (currentGap < MIN_GAP) {
                          const shift = MIN_GAP - currentGap;
                          labelX += shift;
                          if (includeNameInBubble) nameText.x(labelX);
                          seatsText.x(labelX);
                          if (blockedHeight > 0) blockedText.x(labelX);
                          bgX += shift;
                        }
                      } else {
                        // If on left, ensure we don't overlap sector left edge
                        const currentGap = absMinX_u - (bgX + bgW);
                        if (currentGap < MIN_GAP) {
                           const shift = MIN_GAP - currentGap;
                           labelX -= shift;
                           if (includeNameInBubble) nameText.x(labelX);
                           seatsText.x(labelX);
                           if (blockedHeight > 0) blockedText.x(labelX);
                           bgX -= shift;
                        }
                      }

                      bgRect.position({ x: bgX, y: startY - bgPad });
                      bgRect.size({ width: bgW, height: bgH });
                    }
                    // Update leader line to connect centroid to middle of background
                    if (leader) {
                      const targetY = startY + totalLabelHeight / 2;
                      const leaderEndX = isOnRight ? ((bgRect ? bgRect.x() : labelX) - 6) : ((bgRect ? bgRect.x() + bgRect.width() : labelX + baseLabelWidth) + 6);
                      leader.points([absCentroid_u.x, absCentroid_u.y, leaderEndX, targetY]);
                    }
                  }
                } catch { /* ignore rotated label reposition errors */ }
              };
              // Initial absolute conversion then move to layer
              updatePositions();
              try { group.setAttr('_updateExternalPositions', updatePositions); } catch { /* ignore */ }
              externalNodes.forEach(n => {
                n.setAttr('externalLabel', true);
                // Tag with sectorId so we can clean them up when selection state changes
                try { n.setAttr('labelSectorId', sector.sectorId); } catch { /* ignore */ }
                // Remove from group and add to layer if still child of group
                const parent = n.getParent();
                if (parent === group || (parent && parent.name() === 'sector-label-group')) {
                  n.moveTo(this.layer!);
                }
              });
              // Keep positions synced on drag / rotation
              group.on('dragmove.externalLabel', () => { updatePositions(); this.layer?.batchDraw(); });
              group.on('dragend.externalLabel', () => { updatePositions(); this.layer?.batchDraw(); });
              group.on('rotationChange.externalLabel', () => { updatePositions(); this.layer?.batchDraw(); });
              // Hover visibility handlers target reparented nodes now
              group.on('mouseenter.showLabels mousemove.showLabels', (e: Konva.KonvaEventObject<MouseEvent>) => { 
                const currentMode = this.sectorLabelMode();
                const shouldShow = (currentMode === 'auto') || (currentMode === 'none') || (currentMode === 'name');
                if (!shouldShow) return;
                
                // Always check Alt key state on hover (enter or move)
                // Only show if Alt is pressed
                const isAltPressed = e.evt.altKey;
                const areLabelsVisible = externalNodes[0]?.visible();
                
                if (isAltPressed && !areLabelsVisible) {
                    try { (group.getAttr('_updateExternalPositions') as (()=>void)|undefined)?.(); } catch { /* ignore */ }
                    externalNodes.forEach(n => {
                      // Don't show blocked text if it's empty
                      if (n === blockedText && n.text() === '') return;
                      n.visible(true);
                    });
                    this.layer?.batchDraw();
                } else if (!isAltPressed && areLabelsVisible) {
                    externalNodes.forEach(n => n.visible(false));
                    this.layer?.batchDraw();
                }
              });
              group.on('mouseleave.showLabels', () => {
                const currentMode = this.sectorLabelMode();
                const shouldShow = (currentMode === 'auto') || (currentMode === 'none') || (currentMode === 'name');
                if (!shouldShow) return;
                
                // Re-hide when pointer leaves
                externalNodes.forEach(n => n.visible(false));
                this.layer?.batchDraw();
              });
              
              // Initial visibility: specific per mode
              // Always hide (default for external bubble)
              externalNodes.forEach(n => n.visible(false));
            }
          } catch { /* ignore reparent errors */ }
          // Ensure background/leader are behind texts using supported Konva calls
          try {
            // put leader, then bgRect above it, then ensure texts are on top.
            // All must be moveToTop to sit above the sector shapes on the layer.
            leader.moveToTop();
            bgRect.moveToTop();
            nameText.moveToTop();
            seatsText.moveToTop();
          } catch (e) {
            // ignore ordering failures
          }

          // Keep labels visible only when selected; otherwise remain hidden until hover
          /* Disabled per user request: Labels only on Alt+Hover now
          if (sector.isSelected) {
            if (includeNameInBubble) nameText.visible(true);
            seatsText.visible(true);
          }
          */

          // Original behavior: hide by default (except if selected) and show on hover in all modes.
          group.on('mouseenter.origShowLabels', () => {
             // Redundant with mouseenter.showLabels above?
             // Original code had both. I've consolidated logic in showLabels above.
             // But existing code structure might expect this.
             // I'll keep it minimal or remove since I handled it above.
             // Actually I will skip it to avoid duplication/conflicts.
          });
          group.on('mouseleave.origShowLabels', () => {
             // Skipped.
          });

          // When not hovering but selected, ensure label remains visible
          // Check initial visibility state logic above covers this.

        } catch (e) {
          // Fallback: keep original behavior of hiding labels
          if (includeNameInBubble) nameText.visible(false);
          seatsText.visible(false);
        }
      }

      /*
      // Ensure selected sectors always display labels -> Disabled to respect Alt+Hover rule
      if (sector.isSelected) {
        nameText.visible(true);
        seatsText.visible(true);
      }
      */

      if (sector.sectorId != null) this.sectorLabels.set(sector.sectorId, { name: nameText, seats: seatsText, blocked: blockedText, bgRect: bgRect });

      // Apply visibility for non-external labels (normal sectors)
      const visibleMode = this.sectorLabelMode();

      if (!nameText.getAttr('externalLabel')) {
          if (visibleMode === 'none') {
              nameText.visible(false);
          } else if (visibleMode === 'name') {
              nameText.visible(true);
          } else if (visibleMode === 'name_seats' || visibleMode === 'auto') {
              nameText.visible(true);
          }
      }

      if (!seatsText.getAttr('externalLabel')) {
          if (visibleMode === 'none') {
              seatsText.visible(false);
          } else if (visibleMode === 'name') {
              seatsText.visible(false);
          } else if (visibleMode === 'name_seats' || visibleMode === 'auto') {
              seatsText.visible(true);
          }
      }
      
      if (!blockedText.getAttr('externalLabel')) {
          if (visibleMode === 'none' || visibleMode === 'name') {
              blockedText.visible(false);
          } else if (visibleMode === 'name_seats' || visibleMode === 'auto') {
              blockedText.visible(blockedText.text() !== '');
          }
      }
    } catch (e) { /* ignore labeling cache errors */ }

    // IMPORTANT: Add seats AFTER labels to ensure seats appear on top when visible
    // This fixes the z-index issue where seats were under labels at zoom >= 180%
    this.renderSeatsOptimized(group, sector, seatPositions);

    // Add event handlers to group (for fallback if outline is missing)
    group.on('click', (e) => {
      e.cancelBubble = true;
      this.onSectorRectClick(sector, e);
    });
    group.on('mouseenter', () => {
      if (this.mode === 'edit') {
        this.stage!.container().style.cursor = 'grab';
      }
    });
    group.on('mouseleave', () => {
      this.stage!.container().style.cursor = 'default';
    });
    group.on('dragstart', () => {
      this.onSectorDragStart(sector);
    });
    group.on('dragmove', () => {
      this.onSectorDragMove(sector, group);
    });
    group.on('dragend', () => {
      // Reset offset after drag to avoid future jumps
      group.offsetX(0);
      group.offsetY(0);
      this.onSectorDragEnd(sector, group);
    });

    // --- Reservation-preview sector allocation overlay ---
    // Show a proportional filled area for the sector when seats are not visible
    // (zoom < 1.8) and we're in reservation-preview mode. The overlay is a
    // clipped rectangle whose visible width equals the allocated percentage
    // of seats and is clipped to the sector polygon (convex hull).
    try {
      // Remove any previous allocation overlay when re-creating the group
      const prev = group.findOne('.sector-allocation-group') as Konva.Group;
      if (prev) prev.destroy();

      const seatsVisible = this.showSeats();
      if (this.mode === 'reservation-preview' && !seatsVisible && seatPositions && seatPositions.length > 0) {
        // Align fill to the visible sector border and support one-row sectors.
        const polygon = this.getOverlayPolygonFromSector(group, seatPositions);
        if (polygon.length < 3) return group;

        // Compute bounding box for the clipping polygon
        const minX = Math.min(...polygon.map(p => p.x));
        const maxX = Math.max(...polygon.map(p => p.x));
        const minY = Math.min(...polygon.map(p => p.y));
        const maxY = Math.max(...polygon.map(p => p.y));
        const bboxWidth = Math.max(1, maxX - minX);
        const bboxHeight = Math.max(1, maxY - minY);

        // Collect seatIds for this sector
        const seatIds: number[] = [];
        if (sector.rows) {
          sector.rows.forEach(r => { if (r.seats) r.seats.forEach(s => { if (s && s.seatId) seatIds.push(s.seatId); }); });
        } else {
          seatPositions.forEach(p => { if (p.seatId) seatIds.push(p.seatId); });
        }

        const totalSeats = seatIds.length || (sector.numberOfSeats ?? seatPositions.length) || 0;

        // Count allocated seats considering pending changes first, then authoritative reservations
        let allocatedCount = 0;
        if (totalSeats > 0) {
          seatIds.forEach(id => {
            const pending = this.pendingReservationMap.get(id);
            if (pending && Object.prototype.hasOwnProperty.call(pending, 'participantId')) {
              if ((pending as any).participantId != null) allocatedCount++;
              return;
            }
            const res = this.reservationData?.find(r => r.seatId === id && r.participantId != null);
            if (res) allocatedCount++;
          });
        }

        const ratio = totalSeats > 0 ? Math.max(0, Math.min(1, allocatedCount / totalSeats)) : 0;

        if (ratio > 0) {
          // Create a group that will clip its children to the sector polygon.
          // The group's origin is placed at minX/minY so the rect can be local to it.
          const allocGroup = new Konva.Group({
            x: minX,
            y: minY,
            listening: false,
            name: 'sector-allocation-group'
          });

          // Define clipping based on polygon coordinates adjusted to group origin
          allocGroup.clipFunc((ctx: any) => {
            if (!polygon || polygon.length === 0) return;
            ctx.beginPath();
            ctx.moveTo(polygon[0].x - minX, polygon[0].y - minY);
            for (let i = 1; i < polygon.length; i++) ctx.lineTo(polygon[i].x - minX, polygon[i].y - minY);
            ctx.closePath();
            ctx.clip();
          });

          const allocRect = new Konva.Rect({
              x: 0,
              y: 0,
              width: bboxWidth * ratio,
              height: bboxHeight,
              fill: this.getSectorAccentColor(sector),
              opacity: 0.92,
              name: 'sector-allocation-fill',
              listening: false
            });

          allocGroup.add(allocRect);
          // Add behind seats/labels but above outline fill
          group.add(allocGroup);
          allocGroup.moveToBottom();
          // Ensure sector labels are on top of the allocation fill
          try {
            const texts = group.find('Text');
            texts.forEach(node => (node as Konva.Node).moveToTop());
          } catch (e) { /* ignore */ }
          // Ensure outline remains visible on top of the fill
          const outlineNode = group.findOne('.sector-outline') as Konva.Line;
          if (outlineNode) outlineNode.moveToTop();
        }
      }
    } catch (e) {
      // don't let overlay errors break sector rendering
      console.error('Failed to create sector allocation overlay', e);
    }

    
    return group;
  }

  // Remove any external label nodes (reparented to layer) associated with a sector
  private removeExternalLabelNodesForSector(sectorId: number): void {
    if (!this.layer) return;
    try {
      const nodes = this.layer.find((n: any) => {
        try {
          return n.getAttr && n.getAttr('externalLabel') && n.getAttr('labelSectorId') === sectorId;
        } catch { return false; }
      });
      nodes.forEach(n => { try { (n as Konva.Node).destroy(); } catch { /* ignore */ } });
      // After removal redraw layer (safe guard)
      try { this.layer.batchDraw(); } catch { /* ignore */ }
    } catch { /* ignore */ }
  }

  // Mark that a full render is needed
  private markNeedsFullRender() {
    this.needsFullRender = true;
  }

  // Update Konva visuals for a single sector (rotation, labels, outline)
  private updateKonvaForSector(sector: EditableSector) {
    if (!this.layer) return;
    const sectorId = sector.sectorId!;
    const group = this.sectorGroups.get(sectorId);
    if (!group) {
      // If the group hasn't been created yet, request a full render so it will be built
      this.markNeedsFullRender();
      return;
    }

    // Update rotation on group
    try {
      group.rotation(sector.rotation ?? 0);
    } catch (e) {
      // ignore
    }

    // Update text labels (name and seats) if present
    try {
      // Update label group rotation if it exists
      const labelGroup = group.findOne('.sector-label-group') as Konva.Group;
      if (labelGroup && sector.labelRotation !== undefined) {
        labelGroup.rotation(sector.labelRotation);
      }
      
      const texts = group.find('Text') as Konva.Text[];
      if (texts && texts.length > 0) {
        // Find name label and update text
        const nameLabel = group.findOne('.sector-name-label') as Konva.Text;
        if (nameLabel) {
          const showOrder = this.showOrders() && (sector.orderNumber != null && sector.orderNumber > 0);
          const displayName = showOrder
            ? `${sector.orderNumber}. ${sector.name ?? 'Unnamed Sector'}`
            : (sector.name ?? 'Unnamed Sector');
          nameLabel.text(displayName);
          // Update font size if changed
          if (sector.labelFontSize !== undefined) {
            nameLabel.fontSize(sector.labelFontSize);
          }
        }
      }
      if (texts && texts.length > 1) {
        try {
          // Determine seatIds for this sector from cached seats if possible
          const seats = this.sectorSeats.get(sector.sectorId! ) ?? [];
          const seatIds: number[] = seats.map(s => s.getAttr('seatId')).filter((id: any) => typeof id === 'number');
          const total = seatIds.length > 0 ? seatIds.length : (sector.numberOfSeats ?? 0);
          const seatsLabelText = this.translate.instant('VENUES.COMMON.SEATS');
          let seatsText = `${seatsLabelText}: ${total}`;
          let blockedText = '';
          if (this.isReservationLike()) {
            const stats = this.computeSeatStats(seatIds);
            seatsText = `${seatsLabelText}: ${stats.allocated - stats.blocked} / ${total - stats.blocked}`;
            if (stats.blocked > 0) {
              const blockedLabel = this.translate.instant('VENUES.MAP.BLOCKED').toLowerCase();
              blockedText = `${stats.blocked} ${blockedLabel}`;
            }
          }
          // Update seats label
          const seatsLabel = group.findOne('.sector-seats-label') as Konva.Text;
          if (seatsLabel) {
            seatsLabel.text(seatsText);
          }
          if (texts.length > 2) {
             (texts[2] as Konva.Text).text(blockedText);
             (texts[2] as Konva.Text).visible(blockedText !== '' && this.sectorLabelMode() === 'name_seats');
          }
        } catch (e) {
          const seatsLabel = group.findOne('.sector-seats-label') as Konva.Text;
          if (seatsLabel) {
            seatsLabel.text(`${this.translate.instant('VENUES.COMMON.SEATS')}: ${sector.numberOfSeats ?? 0}`);
          }
        }
      }
    } catch (e) {
      // ignore
    }

    // Also update any cached external label nodes that were reparented to the layer
    try {
      const cached = this.sectorLabels.get(sectorId);
      if (cached) {
        const showOrder = this.showOrders() && (sector.orderNumber != null && sector.orderNumber > 0);
        const displayNameExternal = showOrder
            ? `${sector.orderNumber}. ${sector.name ?? 'Unnamed Sector'}`
            : (sector.name ?? 'Unnamed Sector');
        try { cached.name.text(displayNameExternal); } catch { /* ignore */ }

        // Compute seat count for external label text similar to in-label logic
        const seatNodes = this.sectorSeats.get(sectorId) ?? [];
        const seatIds: number[] = seatNodes.map(s => s.getAttr('seatId')).filter((id: any) => typeof id === 'number');
        const totalSeatsForLabel = seatIds.length > 0 ? seatIds.length : (sector.numberOfSeats ?? 0);
        const seatsLabel = this.translate.instant('VENUES.COMMON.SEATS');
        let seatsLabelExternal = `${seatsLabel}: ${totalSeatsForLabel}`;
        let blockedLabelExternal = '';
        if (this.isReservationLike()) {
          const stats = this.computeSeatStats(seatIds);
          seatsLabelExternal = `${seatsLabel}: ${stats.allocated - stats.blocked} / ${totalSeatsForLabel - stats.blocked}`;
          if (stats.blocked > 0) {
            const blockedLabel = this.translate.instant('VENUES.MAP.BLOCKED').toLowerCase();
            blockedLabelExternal = `${stats.blocked} ${blockedLabel}`;
          }
        }
        try { cached.seats.text(seatsLabelExternal); } catch { /* ignore */ }
        try { 
          if (cached.blocked) {
            cached.blocked.text(blockedLabelExternal);
            const isVisible = blockedLabelExternal !== '' && this.sectorLabelMode() === 'name_seats';
            cached.blocked.visible(isVisible);
            
            if (cached.bgRect) {
               const bgPadding = 6;
               let bgHeight = cached.name.height() + cached.seats.height() + bgPadding * 2 + 4;
               if (isVisible) {
                  bgHeight += cached.blocked.height() + 2;
               }
               cached.bgRect.height(bgHeight);
            }
          }
        } catch { /* ignore */ }

        // If the group stored an update function for external label absolute positions, call it
        try {
          const updateFn = (group && (group.getAttr && group.getAttr('_updateExternalPositions')));
          if (typeof updateFn === 'function') {
            try { (updateFn as Function)(); } catch { /* ignore per-sector */ }
          }
        } catch { /* ignore */ }
      }
    } catch (e) { /* ignore external label refresh errors */ }

    // Update outline appearance if exists
    try {
      const outline = group.findOne('.sector-outline') as Konva.Line;
        if (outline) {
        outline.stroke(this.getSectorStrokeColor(sector));
        outline.strokeWidth(sector.isSelected ? 3 : 2);
        // Match draw logic: use a transparent fill only when seats are hidden so
        // allocation overlays remain visible; otherwise use solid sector color.
        const seatsVisibleLocal = this.showSeats();
        const shouldUseTransparentFill = !seatsVisibleLocal && this.isReservationLike();
        if (shouldUseTransparentFill) {
          outline.fill(this.withAlpha(this.getSectorColor(sector), 0.25));
        } else {
          outline.fill(this.getSectorColor(sector));
        }
      }
    } catch (e) {
      // ignore
    }

    // Ensure seats/labels z-order and redraw
    try {
      this.fixLayerZOrder();
      this.layer.batchDraw();
    } catch (e) {
      // ignore
    }
  }

  // Optimized seat rendering - inspired by KonvaTest approach
  private renderSeatsOptimized(group: Konva.Group, sector: EditableSector, seatPositions: {x: number, y: number, seatId?: number, seatRowId?: number}[]) {
    const sectorId = sector.sectorId!;
    const seatRadius = this.getSeatRenderRadius();
    
    // Check if we already have seats for this sector
    let existingSeats = this.sectorSeats.get(sectorId);
    
    // Determine if seats should be visible
    const seatsVisible = this.showSeats();
    
    if (!existingSeats) {
      // Create seats for the first time - like KonvaTest
      existingSeats = [];
      
      seatPositions.forEach((pos, index) => {
        const seat = new Konva.Circle({
          x: pos.x,
          y: pos.y,
          radius: seatRadius,
          fill: this.defaultSeatColor,
          stroke: '#37474F',
          strokeWidth: 0.9,
          name: `seat-${index}`,
          visible: seatsVisible, // Set initial visibility based on zoom
          listening: true
        });
        
        // Set the seatId attribute for reservation tracking
        if (pos.seatId) {
          seat.setAttr('seatId', pos.seatId);
        }
        if (pos.seatRowId) {
          seat.setAttr('seatRowId', pos.seatRowId);
        }

        // Initialize originalParticipantId to null for newly created seats
        seat.setAttr('originalParticipantId', null);

  // If we're in reservation-like mode, attempt to apply any existing reservation
  // for this seat so recreated seats keep their assigned colors.
  if ((this.mode === 'reservation' || this.mode === 'reservation-preview') && pos.seatId) {
          // First prefer any pending (unsaved) reservation change for this seat so
          // temporary allocations keep their colors when sectors are re-rendered.

          const pending = this.pendingReservationMap.get(pos.seatId);
          // Authoritative reservation from backend (if exists)
          const reservation = this.reservationData?.find(r => r.seatId === pos.seatId);
          // original assignment should come from backend/initial map, not from pending
          const originalPid = reservation?.participantId ?? this.initialSeatAssignments.get(pos.seatId ?? -1) ?? null;
          // If a pending entry exists we must honor it even if it explicitly sets participantId to null.
          // Use presence of the 'participantId' property on the pending object as the signal.
          let assignedPid: number | null = null;
          if (pending && Object.prototype.hasOwnProperty.call(pending, 'participantId')) {
            assignedPid = (pending as any).participantId ?? null;
          } else if (reservation?.participantId != null) {
            assignedPid = reservation.participantId;
          } else if (this.initialSeatAssignments.has(pos.seatId ?? -1)) {
            assignedPid = this.initialSeatAssignments.get(pos.seatId ?? -1) ?? null;
          } else {
            assignedPid = null;
          }

          if (assignedPid) {
            // Store the current (possibly pending) assignment so fill/tooltip show correctly
            seat.setAttr('participantId', assignedPid);
            // Always store originalParticipantId from authoritative source, not pending
            seat.setAttr('originalParticipantId', originalPid);
            // Ensure we track initial assignments consistently (only authoritative/original)
            if (pos.seatId && originalPid) this.initialSeatAssignments.set(pos.seatId, originalPid);
          } else {
            // No assignment (neither pending nor authoritative)
            seat.setAttr('participantId', null);
            seat.setAttr('originalParticipantId', originalPid);
          }
        }
  // Add simple event handlers like KonvaTest
        // Add simple event handlers like KonvaTest
        seat.on('mouseover', () => {
          this.stage!.container().style.cursor = 'pointer';
          // Preserve previous stroke and width so we can restore on mouseout
          seat.setAttr('_prevStroke', seat.stroke());
          seat.setAttr('_prevStrokeWidth', seat.strokeWidth());
          // Visual hover indicator: thicker, colored border (keeps the seat fill intact)
          seat.stroke('#1976d2');
          seat.strokeWidth(2);
          
          // Show tooltip with seat information when seats are visible
          if (this.showSeats()) {
            this.ensureSeatTooltip();
            if (!this.seatTooltip) return;
            
            // Get seat info (row name and seat number)
            const { rowName, seatNumber } = this.getSeatInfoFromIndex(sector, index);
            
            // Set tooltip text with sector name, row name, and seat number (translated)
            const sectorLabel = this.translate.instant('VENUES.COMMON.SECTOR');
            // Try to get a translation for 'Row', fallback to 'Row' if not present
            let rowLabel = this.translate.instant('VENUES.MAP.ROW');
            if (rowLabel === 'VENUES.MAP.ROW') rowLabel = 'Row';
            const seatLabel = this.translate.instant('VENUES.COMMON.SEAT');
            const tooltipText = `${sectorLabel}: ${sector.name || 'Unknown'}\n${rowLabel}: ${rowName}\n${seatLabel}: ${seatNumber}`;
            const labelText = this.seatTooltip.findOne('Text') as Konva.Text;
            labelText.text(tooltipText);
            
            // Position tooltip above the seat, adjusted for zoom
            const absPos = seat.getAbsolutePosition();
            const zoom = this.zoomLevel();
            this.seatTooltip.position({
              x: absPos.x / zoom,
              y: absPos.y / zoom - 10
            });
            
            this.seatTooltip.visible(true);
            // Always move tooltip to the top of the layer to ensure it's visible
            this.seatTooltip.moveToTop();
            this.layer!.batchDraw();
          }
        });

          seat.on('mouseout', () => {
          this.stage!.container().style.cursor = 'default';
          // Restore previous stroke and stroke width
          const prevStroke = seat.getAttr('_prevStroke');
          const prevStrokeWidth = seat.getAttr('_prevStrokeWidth');
          if (prevStroke !== undefined) {
            seat.stroke(prevStroke);
            seat.strokeWidth(prevStrokeWidth ?? 0.5);
          } else {
            // sensible defaults if nothing was stored
            seat.stroke('#37474F');
            seat.strokeWidth(0.5);
          }

          // Also restore fill if a previous fill was saved (backwards-compatible)
          const prevFill = seat.getAttr('_prevFill');
          if (this.mode === 'reservation' || this.mode === 'reservation-preview') {
            const pid = seat.getAttr('participantId') as number | null | undefined;
            if (pid) {
              this.updateSeatAppearance(seat, pid);
            } else if (prevFill) {
              seat.fill(prevFill);
            } else {
              seat.fill(this.defaultSeatColor);
            }
          } else if (prevFill) {
            seat.fill(prevFill);
          }

          // Hide tooltip
          if (this.seatTooltip) {
            this.seatTooltip.visible(false);
            this.layer!.batchDraw();
          }
        });

        // Attach click handler only in reservation mode. Handlers will be managed
        // centrally by updateSeatTooltipHandlers when mode changes.
        if (this.mode === 'reservation') {
          this.attachSeatClickHandler(seat, sector);
        }

        existingSeats!.push(seat);
        group.add(seat);

        // Apply initial appearance after adding to group
        if (this.mode === 'reservation' || this.mode === 'reservation-preview') {
            const pid = seat.getAttr('participantId') as number | null | undefined;
            if (pid) {
                this.updateSeatAppearance(seat, pid, group);
            }
        }
      });
      
      // Cache the seats
      this.sectorSeats.set(sectorId, existingSeats);
      existingSeats.forEach(seat => {
        const seatId = seat.getAttr('seatId') as number | undefined;
        if (seatId != null) {
          this.seatsById.set(seatId, seat);
        }
      });
    } else {
      // Update existing seats positions if needed
      existingSeats.forEach((seat, index) => {
        if (index < seatPositions.length) {
          const pos = seatPositions[index];
          if (seat.x() !== pos.x || seat.y() !== pos.y) {
            seat.position(pos);
          }
          // Always update visibility when rendering
          seat.visible(seatsVisible);
          // IMPORTANT: When seats become visible, ensure they're on top of labels
          if (seatsVisible) {
            seat.moveToTop();
          }
          // When in reservation mode ensure seat fill reflects current assignment.
          // Prefer any pending (unsaved) assignment stored in pendingReservationMap so
          // temporary allocations persist across re-renders.
          if (this.mode === 'reservation' || this.mode === 'reservation-preview') {
            const seatId = seat.getAttr('seatId') as number | undefined;
            // Compute effective pid: prefer pending entry (including explicit null),
            // otherwise fall back to existing seat attribute or initial assignment.
            let pid = seat.getAttr('participantId') as number | null | undefined;
            if (seatId != null) {
              const pending = this.pendingReservationMap.get(seatId);
              if (pending && Object.prototype.hasOwnProperty.call(pending, 'participantId')) {
                // pending.participantId may be null to indicate explicit unassignment
                pid = (pending as any).participantId ?? null;
              }
            }

            if (pid != null) {
              this.updateSeatAppearance(seat, pid, group);
              seat.setAttr('participantId', pid);
            } else {
              this.updateSeatAppearance(seat, null, group);
              // ensure attribute is normalized
              seat.setAttr('participantId', null);
            }
          }
        }
      });
    }
  }

  // Helper function to get seat info (row name, seat number) based on index within a sector
  private getSeatInfoFromIndex(sector: EditableSector, seatIndex: number): { rowName: string, seatNumber: string | number } {
    let currentIndex = 0;
    let result: { rowName: string, seatNumber: string | number } = { rowName: 'Unknown', seatNumber: 0 };
    
    if (sector.rows) {
      for (const row of sector.rows) {
        if (row.seats) {
          if (seatIndex >= currentIndex && seatIndex < currentIndex + row.seats.length) {
            // Found the row containing this seat
            const seatIndexInRow = seatIndex - currentIndex;
            const seat = row.seats[seatIndexInRow];
            result = {
              rowName: row.name || `Row ${row.orderNumber || '?'}`,
              seatNumber: seat.seatLabel || seat.orderNumber || seatIndexInRow + 1
            };
            break;
          }
          currentIndex += row.seats.length;
        }
      }
    }
    
    return result;
  }

  // Update seat tooltip handlers for all seats
  private updateSeatTooltipHandlers(): void {
    if (!this.layer) return;
    
    // Iterate through all sectors
    this.editableSectors().forEach(sector => {
      const sectorId = sector.sectorId!;
      const existingSeats = this.sectorSeats.get(sectorId);
      
      if (existingSeats) {
        existingSeats.forEach((seat, index) => {
          // Clear existing event handlers and add new ones
          seat.off('mouseover');
          seat.off('mouseout');
          
          // Add tooltip event handlers
          seat.on('mouseover', () => {
            this.stage!.container().style.cursor = 'pointer';
            // Preserve previous stroke and width so we can restore on mouseout
            seat.setAttr('_prevStroke', seat.stroke());
            seat.setAttr('_prevStrokeWidth', seat.strokeWidth());
            // Visual hover indicator: thicker, colored border (keeps the seat fill intact)
            seat.stroke('#1976d2');
            seat.strokeWidth(2);
            
            // Show tooltip with seat information when seats are visible
            if (this.showSeats()) {
              this.ensureSeatTooltip();
              if (!this.seatTooltip) return;
              
              // Get seat info (row name and seat number)
              const { rowName, seatNumber } = this.getSeatInfoFromIndex(sector, index);
              
                // Set tooltip text with sector name, row name, seat number, and participant name if reserved (translated)
                const sectorLabel = this.translate.instant('VENUES.COMMON.SECTOR');
                let rowLabel = this.translate.instant('VENUES.MAP.ROW');
                if (rowLabel === 'VENUES.MAP.ROW') rowLabel = 'Row';
                const seatLabel = this.translate.instant('VENUES.COMMON.SEAT');
                const reservedByLabel = this.translate.instant('VENUES.MAP.RESERVED_BY');
                let tooltipText = `${sectorLabel}: ${sector.name || 'Unknown'}\n${rowLabel}: ${rowName}\n${seatLabel}: ${seatNumber}`;
                if (this.mode === 'reservation' || this.mode === 'reservation-preview') {
                  const pid = seat.getAttr('participantId') as number | null | undefined;
                  if (pid) {
                    const participant = this.participants().find(p => p.participantId === pid);
                    if (participant) {
                      tooltipText += `\n${reservedByLabel}: ${participant.name}`;
                    }
                  }
                }
                const labelText = this.seatTooltip.findOne('Text') as Konva.Text;
                labelText.text(tooltipText);
              

              // Position tooltip intelligently to stay within stage bounds
              const absPos = seat.getAbsolutePosition();
              const zoom = this.zoomLevel();
              const seatX = absPos.x / zoom;
              const seatY = absPos.y / zoom;
              const seatRadius = seat.radius(); // Get the actual seat radius
              
              // Calculate tooltip dimensions (we need to temporarily show it to measure)
              this.seatTooltip.visible(true);
              const tooltipWidth = this.seatTooltip.width();
              const tooltipHeight = this.seatTooltip.height();
              
              // Get stage bounds
              const stageWidth = this.stage!.width();
              const stageHeight = this.stage!.height();
              
              // Calculate smart positioning
              let tooltipX = seatX;
              let tooltipY = seatY - seatRadius - 8; // Above seat edge - tooltip pointer will be just above seat
              
              // Adjust Y position if tooltip would overflow top edge
              if (tooltipY - tooltipHeight < 0) {
                tooltipY = seatY + seatRadius + 8; // Below seat edge with small gap
                // Update pointer direction to point up when tooltip is below
                const tag = this.seatTooltip.findOne('Tag') as Konva.Tag;
                tag.pointerDirection('up');
              } else {
                // Reset pointer direction to down when tooltip is above
                const tag = this.seatTooltip.findOne('Tag') as Konva.Tag;
                tag.pointerDirection('down');
              }
              
              // Adjust X position if tooltip would overflow left or right edges
              if (tooltipX < 0) {
                tooltipX = 0;
              } else if (tooltipX + tooltipWidth > stageWidth) {
                tooltipX = stageWidth - tooltipWidth;
              }
              
              // Ensure tooltip doesn't overflow bottom edge when positioned below
              if (tooltipY + tooltipHeight > stageHeight) {
                tooltipY = stageHeight - tooltipHeight;
              }
              
              this.seatTooltip.position({
                x: tooltipX,
                y: tooltipY
              });
              
              // Always move tooltip to the top of the layer to ensure it's visible
              this.seatTooltip.moveToTop();
              this.layer!.batchDraw();
            }
          });
          
          seat.on('mouseout', () => {
            this.stage!.container().style.cursor = 'default';
            // Restore previous stroke and stroke width
            const prevStroke = seat.getAttr('_prevStroke');
            const prevStrokeWidth = seat.getAttr('_prevStrokeWidth');
            if (prevStroke !== undefined) {
              seat.stroke(prevStroke);
              seat.strokeWidth(prevStrokeWidth ?? 0.5);
            } else {
              // sensible defaults if nothing was stored
              seat.stroke('#37474F');
              seat.strokeWidth(0.5);
            }

            // Also restore fill if a previous fill was saved (backwards-compatible)
            const prevFill = seat.getAttr('_prevFill');
            if (this.mode === 'reservation' || this.mode === 'reservation-preview') {
              const pid = seat.getAttr('participantId') as number | null | undefined;
              if (pid) {
                this.updateSeatAppearance(seat, pid);
              } else if (prevFill) {
                seat.fill(prevFill);
              } else {
                seat.fill(this.defaultSeatColor);
              }
            } else if (prevFill) {
              seat.fill(prevFill);
            }

            // Hide tooltip
            if (this.seatTooltip) {
              this.seatTooltip.visible(false);
              this.layer!.batchDraw();
            }
          });
          // Manage click handlers based on mode
          // First remove any existing click handler to avoid duplicates
          try { seat.off('click'); } catch (e) { /* ignore */ }
          if (this.mode === 'reservation') {
            this.attachSeatClickHandler(seat, sector);
          }
        });
      }
    });
  }

  private handleRowSelection(seatRowId: number, sector: EditableSector, clickedSeatPid: number | null) {
    // Find all seats in this row
    const seatsInRow = this.sectorSeats.get(sector.sectorId!)?.filter(s => s.getAttr('seatRowId') === seatRowId) || [];
    
    const selectedPid = this.selectedParticipantId();
    const eventId = this.eventData?.eventId;
    if (!eventId) return;

    let remainingTickets = Infinity;
    let hasTicketLimit = false;

    // Check ticket limits if assigning
    if (selectedPid !== null && selectedPid !== this.BLOCKED_PARTICIPANT_ID) {
        const participant = this.participants().find(p => p.participantId === selectedPid);
        const tickets = Number(participant?.allTicketCount) || 0;
        const reserved = participant ? this.getReservedSeatsForParticipant(participant) : 0;
        
        if (tickets > 0) {
            hasTicketLimit = true;
            remainingTickets = tickets - reserved;
            if (remainingTickets <= 0) {
                 this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.TICKET_LIMIT_REACHED', { tickets }), this.translate.instant('BUTTON.CLOSE'), { duration: 2500, horizontalPosition: 'center', verticalPosition: 'top' });
                 return;
            }
        }
    }

    // Check if we should assign or unassign
    let shouldAssign = false;
    if (selectedPid !== null) {
        // If we didn't click on a seat we already own, we want to assign to all available spots.
        // If we clicked on a seat we ALREADY own, we want to unassign our seats in this row (toggle).
        shouldAssign = (clickedSeatPid !== selectedPid);
    }
    
    let seatsChanged = 0;

    // Apply changes
    seatsInRow.forEach(s => {
        const currentPid = s.getAttr('participantId');
        const originalPid = s.getAttr('originalParticipantId');
        const sId = s.getAttr('seatId');
        
        // Skip blocked seats if we are not the blocker
        if (currentPid === this.BLOCKED_PARTICIPANT_ID && selectedPid !== this.BLOCKED_PARTICIPANT_ID) {
            return;
        }
        
        if (shouldAssign) {
            // Assign to selectedPid
            if (currentPid !== selectedPid) {
                // Skip if seat is already allocated to another participant
                if (currentPid != null) {
                    return;
                }

                // Check limit before assigning
                if (hasTicketLimit && remainingTickets <= 0) {
                    return; // Skip this seat, limit reached
                }

                // Logic to assign
                let existingReservationId: number | undefined;
                const pidToCheck = originalPid ?? currentPid;
                if (pidToCheck) existingReservationId = this.findReservationIdForParticipantSeat(pidToCheck, sId);
                if (!existingReservationId) existingReservationId = this.findReservationIdForSeat(sId);
                
                s.setAttr('participantId', selectedPid);
                this.updateSeatAppearance(s, selectedPid);
                this.addPendingReservationChange({ id: existingReservationId, eventId, participantId: selectedPid, seatId: sId, oldParticipantId: originalPid ?? (currentPid || undefined) });
                
                if (hasTicketLimit) {
                    remainingTickets--;
                }
                seatsChanged++;
            }
        } else {
            // Unassign (set to null)
            // If we have a selected participant, only unassign THEIR seats in this row.
            // If no participant selected (selectedPid is null), unassign everything we can.
            if (currentPid !== null && (selectedPid === null || currentPid === selectedPid)) {
                // Logic to unassign
                let reservationId: number | undefined;
                if (originalPid) reservationId = this.findReservationIdForParticipantSeat(originalPid, sId);
                if (!reservationId && currentPid) reservationId = this.findReservationIdForParticipantSeat(currentPid, sId);
                if (!reservationId) reservationId = this.findReservationIdForSeat(sId);
                
                s.setAttr('participantId', null);
                this.updateSeatAppearance(s, null);
                this.addPendingReservationChange({ id: reservationId, eventId, seatId: sId, oldParticipantId: originalPid ?? currentPid });
                seatsChanged++;
            }
        }
    });
    
    if (shouldAssign && hasTicketLimit && remainingTickets <= 0 && seatsChanged > 0) {
         this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.SEATS_RESERVED_LIMIT', { seats: seatsChanged }), this.translate.instant('BUTTON.CLOSE'), { duration: 2500, horizontalPosition: 'center', verticalPosition: 'top' });
    }
    
    this.layer!.batchDraw();
  }

  // Attach a click handler to a seat for reservation interactions
  private attachSeatClickHandler(seat: Konva.Circle, sector: EditableSector) {
    const clickHandler = (e: any) => {
      e.cancelBubble = true;
      const isShiftPressed = e.evt.shiftKey;
      const seatRowId = seat.getAttr('seatRowId');
      
      if (isShiftPressed && seatRowId) {
          // Determine the PID of the clicked seat to decide toggle behavior
          const clickedSeatPid = seat.getAttr('participantId') as number | null | undefined;
          // Handle row selection
          this.handleRowSelection(seatRowId, sector, clickedSeatPid ?? null);
          return;
      }

      const selectedPid = this.selectedParticipantId();
      const currentPid = seat.getAttr('participantId') as number | null | undefined;
      const originalPid = seat.getAttr('originalParticipantId') as number | null | undefined;
      const seatId = seat.getAttr('seatId') as number;
      const eventId = this.eventData?.eventId;
      if (!eventId) return; // No event context

      // Check if seat is blocked
      if (currentPid === this.BLOCKED_PARTICIPANT_ID) {
        // If trying to unblock (selectedPid is null or same blocked ID), allow it
        // If trying to assign a real participant, block it
        if (selectedPid !== null && selectedPid !== this.BLOCKED_PARTICIPANT_ID) {
          this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.SEAT_BLOCKED'), this.translate.instant('BUTTON.CLOSE'), { duration: 2500, horizontalPosition: 'center', verticalPosition: 'top' });
          return;
        }
      }

      if (selectedPid == null) {
        if (currentPid) {
          // compute reservation id for removal
          let reservationId: number | undefined;
          if (originalPid) reservationId = this.findReservationIdForParticipantSeat(originalPid, seatId);
          if (!reservationId && currentPid) reservationId = this.findReservationIdForParticipantSeat(currentPid, seatId);
          if (!reservationId) reservationId = this.findReservationIdForSeat(seatId);

          // Update visual state first, then add pending change so tracking reads new state
          seat.setAttr('participantId', null);
          this.updateSeatAppearance(seat, null);
          this.layer!.batchDraw();

          this.addPendingReservationChange({ id: reservationId, eventId, seatId, oldParticipantId: originalPid ?? currentPid });
        }
      } else if (currentPid === selectedPid) {
        let reservationIdToggle: number | undefined;
        if (originalPid) reservationIdToggle = this.findReservationIdForParticipantSeat(originalPid, seatId);
        if (!reservationIdToggle) reservationIdToggle = this.findReservationIdForParticipantSeat(selectedPid, seatId);
        if (!reservationIdToggle) reservationIdToggle = this.findReservationIdForSeat(seatId);

        // Unassign visually first
        seat.setAttr('participantId', null);
        this.updateSeatAppearance(seat, null);
        this.layer!.batchDraw();

        this.addPendingReservationChange({ id: reservationIdToggle, eventId, seatId, oldParticipantId: originalPid ?? selectedPid });
      } else {
        let existingReservationId: number | undefined;
        const pidToCheck = originalPid ?? currentPid;
        if (pidToCheck) existingReservationId = this.findReservationIdForParticipantSeat(pidToCheck, seatId);
        if (!existingReservationId) existingReservationId = this.findReservationIdForSeat(seatId);
        // Before assigning, enforce participant ticket limit
        const participant = this.participants().find(p => p.participantId === selectedPid);
        const tickets = Number(participant?.allTicketCount) || 0;
        const reserved = participant ? this.getReservedSeatsForParticipant(participant) : 0;
        if (selectedPid !== this.BLOCKED_PARTICIPANT_ID && tickets > 0 && reserved >= tickets) {
          // Participant has no remaining tickets — do not allow allocation
          this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.LIMIT_REACHED_GENERIC'), this.translate.instant('BUTTON.CLOSE'), { duration: 2500, horizontalPosition: 'center', verticalPosition: 'top' });
          return;
        }

        // Assign visually first
        seat.setAttr('participantId', selectedPid);
        this.updateSeatAppearance(seat, selectedPid);
        this.layer!.batchDraw();

        this.addPendingReservationChange({ id: existingReservationId, eventId, participantId: selectedPid, seatId, oldParticipantId: originalPid ?? (currentPid || undefined) });
      }
      this.layer!.batchDraw();
    };
    // store handler on seat so it can be removed later
    seat.setAttr('_clickHandler', clickHandler);
    seat.on('click', clickHandler);
  }

  // Detach click handler from a seat if present
  private detachSeatClickHandler(seat: Konva.Circle) {
    try {
      const handler = seat.getAttr('_clickHandler');
      if (handler) {
        seat.off('click', handler);
        seat.setAttr('_clickHandler', null);
      } else {
        seat.off('click');
      }
    } catch (e) {
      // ignore
    }
  }
  private getConvexHull(points: {x: number, y: number}[]): {x: number, y: number}[] {
    // Andrew's monotone chain algorithm
    const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
    const lower: {x: number, y: number}[] = [];
    for (const p of sorted) {
      while (lower.length >= 2 && this.cross(lower[lower.length-2], lower[lower.length-1], p) <= 0) lower.pop();
      lower.push(p);
    }
    const upper: {x: number, y: number}[] = [];
    for (let i = sorted.length - 1; i >= 0; i--) {
      const p = sorted[i];
      while (upper.length >= 2 && this.cross(upper[upper.length-2], upper[upper.length-1], p) <= 0) upper.pop();
      upper.push(p);
    }
    upper.pop();
    lower.pop();
    return lower.concat(upper);
  }
  private cross(o: {x: number, y: number}, a: {x: number, y: number}, b: {x: number, y: number}) {
    return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  }

  // Prefer the rendered sector outline as the overlay clip polygon so
  // reservation fills match the visible border (including one-row sectors).
  private getOverlayPolygonFromSector(
    group: Konva.Group,
    seatPositions: { x: number; y: number }[]
  ): { x: number; y: number }[] {
    const outlineNode = group.findOne('.sector-outline') as Konva.Line | null;
    if (outlineNode && typeof outlineNode.points === 'function') {
      const raw = outlineNode.points();
      if (Array.isArray(raw) && raw.length >= 6) {
        const polygon: { x: number; y: number }[] = [];
        for (let i = 0; i < raw.length - 1; i += 2) {
          polygon.push({ x: raw[i], y: raw[i + 1] });
        }
        if (polygon.length >= 3) return polygon;
      }
    }

    const hull = seatPositions.length > 2 ? this.getConvexHull(seatPositions) : seatPositions;
    if (hull.length >= 3) return hull;

    // Collinear fallback: minimal polygon so clipping still has area.
    if (seatPositions.length >= 2) {
      const xs = seatPositions.map(p => p.x);
      const ys = seatPositions.map(p => p.y);
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      const width = Math.max(1, maxX - minX);
      const height = Math.max(1, maxY - minY);
      return [
        { x: minX, y: minY },
        { x: minX + width, y: minY },
        { x: minX + width, y: minY + height },
        { x: minX, y: minY + height }
      ];
    }

    if (seatPositions.length === 1) {
      const p = seatPositions[0];
      const half = 1;
      return [
        { x: p.x - half, y: p.y - half },
        { x: p.x + half, y: p.y - half },
        { x: p.x + half, y: p.y + half },
        { x: p.x - half, y: p.y + half }
      ];
    }

    return [];
  }

  // Lightweight overlay creation for reservation-preview mode. This only builds
  // the clipped allocation fills and avoids recreating entire sector groups which
  // is expensive during zoom operations.
  private createAllocationOverlays(): void {
    if (!this.layer) return;

    const seatsVisible = this.showSeats();
    if (seatsVisible) return; // nothing to do when seats are visible

    const sectors = this.editableSectors() || [];
    sectors.forEach(sector => {
      const sectorId = sector.sectorId!;
      const group = this.sectorGroups.get(sectorId);
      if (!group) return;

      // Remove existing overlay(s)
      try {
        const prev = group.findOne('.sector-allocation-group') as Konva.Group;
        if (prev) prev.destroy();
      } catch (e) { /* ignore */ }

      // Build seatPositions from cached seats if available, otherwise try sector.rows
      const seats = this.sectorSeats.get(sectorId) || [];
      const seatPositions: {x:number,y:number,seatId?:number}[] = [];
      if (seats && seats.length > 0) {
        seats.forEach(s => {
          seatPositions.push({ x: s.x(), y: s.y(), seatId: s.getAttr('seatId') });
        });
      } else if (sector.rows) {
        // Fallback: regenerate positions similar to drawSectorShape scale
        const seatRadius = 3;
        const seatSpacing = 2;
        let maxRowLength = 0;
        sector.rows.forEach(row => { if (row.seats) maxRowLength = Math.max(maxRowLength, row.seats.length); });
        sector.rows.forEach((row, rowIdx) => {
          if (!row.seats) return;
          row.seats.forEach((seat, seatIdx) => {
            const scaleFactor = 0.4;
            const rowY = rowIdx * (seatRadius * 2 + seatSpacing) * scaleFactor;
            const rowOffset = (maxRowLength - (row.seats?.length||0)) * (seatRadius + seatSpacing/2) * scaleFactor;
            const x = (seatIdx * (seatRadius * 2 + seatSpacing) + rowOffset) * scaleFactor;
            const y = rowY;
            seatPositions.push({ x, y, seatId: seat.seatId });
          });
        });
      }

      if (!seatPositions || seatPositions.length === 0) return;

      // Use the visible sector polygon to keep overlay aligned with borders.
      const polygon = this.getOverlayPolygonFromSector(group, seatPositions);
      if (polygon.length < 3) return;

      const minX = Math.min(...polygon.map(p => p.x));
      const maxX = Math.max(...polygon.map(p => p.x));
      const minY = Math.min(...polygon.map(p => p.y));
      const maxY = Math.max(...polygon.map(p => p.y));
      const bboxWidth = Math.max(1, maxX - minX);
      const bboxHeight = Math.max(1, maxY - minY);

      // gather seatIds
      const seatIds: number[] = [];
      if (sector.rows) {
        sector.rows.forEach(r => { if (r.seats) r.seats.forEach(s => { if (s && s.seatId) seatIds.push(s.seatId); }); });
      } else {
        seatPositions.forEach(p => { if (p.seatId) seatIds.push(p.seatId); });
      }

      const totalSeats = seatIds.length || (sector.numberOfSeats ?? seatPositions.length) || 0;
      let allocatedCount = 0;
      if (totalSeats > 0) {
        seatIds.forEach(id => {
          const pending = this.pendingReservationMap.get(id);
          if (pending && Object.prototype.hasOwnProperty.call(pending, 'participantId')) {
            if ((pending as any).participantId != null) allocatedCount++;
            return;
          }
          const res = this.reservationData?.find(r => r.seatId === id && r.participantId != null);
          if (res) allocatedCount++;
        });
      }

      const ratio = totalSeats > 0 ? Math.max(0, Math.min(1, allocatedCount / totalSeats)) : 0;
      if (ratio <= 0) return;

      // Create clipping group and rect (same approach as drawSectorShape)
      try {
        const allocGroup = new Konva.Group({ x: minX, y: minY, listening: false, name: 'sector-allocation-group' });
        allocGroup.clipFunc((ctx: any) => {
          if (!polygon || polygon.length === 0) return;
          ctx.beginPath();
          ctx.moveTo(polygon[0].x - minX, polygon[0].y - minY);
          for (let i = 1; i < polygon.length; i++) ctx.lineTo(polygon[i].x - minX, polygon[i].y - minY);
          ctx.closePath();
          ctx.clip();
        });

  const allocRect = new Konva.Rect({ x: 0, y: 0, width: bboxWidth * ratio, height: bboxHeight, fill: this.getSectorAccentColor(sector), opacity: 1, name: 'sector-allocation-fill', listening: false });
        allocGroup.add(allocRect);
        group.add(allocGroup);
        // Ensure sector labels are on top of the allocation fill
        try {
          const texts = group.find('Text');
          texts.forEach(node => (node as Konva.Node).moveToTop());
        } catch (e) { /* ignore */ }
        // Ensure outline remains visible on top of the fill
        const outlineNode = group.findOne('.sector-outline') as Konva.Line;
        if (outlineNode) outlineNode.moveToTop();
      } catch (e) {
        // ignore overlay creation errors
      }
    });

    // single draw at end
  this.fixLayerZOrder();
  this.layer.batchDraw();
  }

  // Restrict canvas panning so the grid always covers the visible area
  private applyPanBounds(position: { x: number; y: number }): { x: number; y: number } {
    if (!this.stage) return position;
    // Get the visible container size
    const container = this.canvasContainer?.nativeElement;
    const containerWidth = container?.clientWidth || 0;
    const containerHeight = container?.clientHeight || 0;
    // Allow panning so any part of the canvas can be visible
    const minX = Math.min(0, containerWidth - this.canvasWidth);
    const minY = Math.min(0, containerHeight - this.canvasHeight);
    const maxX = 0;
    const maxY = 0;
    return {
      x: Math.max(minX, Math.min(maxX, position.x)),
      y: Math.max(minY, Math.min(maxY, position.y))
    };
  }

  // Canvas panning and scrolling methods
  onCanvasWheel(event: WheelEvent) {
    if (!this.stage) return;
    
    if (event.ctrlKey) {
      // Zoom functionality with Ctrl+scroll
      event.preventDefault();
      
      // Determine zoom direction
      if (event.deltaY < 0) {
        this.zoomIn();
      } else {
        this.zoomOut();
      }
    }
    // For regular scroll without Ctrl, allow natural HTML container scrolling
    // Don't prevent default - let the browser handle it naturally
  }
  
  onCanvasMouseDown(event: MouseEvent) {
    // Allow panning in preview mode (no Alt required) OR in edit mode with Alt+drag
    if ((this.mode === 'preview' && event.button === 0) || (this.mode === 'edit' && event.button === 0 && event.altKey)) {
      if (this.canvasContainer) {
        this.isHtmlPanning = true;
        this.htmlPanStart = { x: event.clientX, y: event.clientY };
        const container = this.canvasContainer.nativeElement.parentElement;
        if (container) {
          this.htmlScrollStart = { left: container.scrollLeft, top: container.scrollTop };
          container.style.cursor = 'grabbing';
        }
        event.preventDefault();
        return;
      }
    }
    // No more Konva-based panning - all panning is now HTML scroll-based
  }
  
  onCanvasMouseMove(event: MouseEvent) {
    if (this.isHtmlPanning && this.canvasContainer) {
      const container = this.canvasContainer.nativeElement.parentElement;
      if (container) {
        const dx = event.clientX - this.htmlPanStart.x;
        const dy = event.clientY - this.htmlPanStart.y;
        container.scrollLeft = this.htmlScrollStart.left - dx;
        container.scrollTop = this.htmlScrollStart.top - dy;
      }
      event.preventDefault();
      return;
    }
    // No more Konva-based panning logic needed
  }
  
  onCanvasMouseUp(event: MouseEvent) {
    if (this.isHtmlPanning && this.canvasContainer) {
      const container = this.canvasContainer.nativeElement.parentElement;
      if (container) {
        container.style.cursor = '';
      }
      this.isHtmlPanning = false;
      event.preventDefault();
      return;
    }
    // No more Konva-based panning state to reset
    
    // Reset cursor
    if (this.canvasContainer) {
      this.canvasContainer.nativeElement.style.cursor = 'default';
    }
  }
  onSectorRectClick(sector: EditableSector, event: any) {
    event.cancelBubble = true;
    event.evt?.stopPropagation();
    
  // Don't allow selection in preview/print modes
  if (this.mode === 'preview' || this.mode === 'reservation-preview' || this.mode === 'print-map') return;
    
    this.selectSector(sector, event.evt?.ctrlKey || event.evt?.metaKey);
  }

  // Select sector for label editing - marks sector as selected but doesn't highlight the sector shape
  selectSectorForLabelEdit(sector: EditableSector, event: any) {
    event.cancelBubble = true;
    event.evt?.stopPropagation();
    
    // Don't allow selection in preview/print modes
    if (this.mode === 'preview' || this.mode === 'reservation-preview' || this.mode === 'print-map') return;
    
    const ctrlKey = event.evt?.ctrlKey || event.evt?.metaKey;
    
    // In label mode, we still track selection but won't highlight the sector shape
    this.selectSector(sector, ctrlKey);
    
    // Update label colors without re-rendering entire sector
    this.updateLabelHighlight(sector);
  }

  // Update label text colors based on selection in label mode
  private updateLabelHighlight(sector: EditableSector) {
    if (!this.layer) return;
    const group = this.sectorGroups.get(sector.sectorId!);
    if (!group) return;
    
    const labelGroup = group.findOne('.sector-label-group') as Konva.Group;
    if (!labelGroup) return;
    
    const nameLabel = labelGroup.findOne('.sector-name-label') as Konva.Text;
    const seatsLabel = labelGroup.findOne('.sector-seats-label') as Konva.Text;
    
    if (nameLabel) {
      nameLabel.fill(sector.isSelected && this.editMode() === 'labels' ? 'rgba(33,150,243,1)' : 'rgba(0,0,0,0.85)');
    }
    if (seatsLabel) {
      seatsLabel.fill(sector.isSelected && this.editMode() === 'labels' ? 'rgba(33,150,243,0.9)' : 'rgba(0,0,0,0.7)');
    }
    
    this.layer.batchDraw();
  }

  onSectorHover(sector: EditableSector, event: any) {
    const stage = event.target.getStage();

    if (this.mode !== 'edit') return;

    stage.container().style.cursor = 'grab';
  }

  onSectorMouseLeave(event: any) {
    const stage = event.target.getStage();
    if (stage) {
      stage.container().style.cursor = 'default';
    }
  }
  // Sector selection
  selectSector(sector: EditableSector, addToSelection = false) {
    console.log('Selecting sector:', sector.name, 'Add to selection:', addToSelection);
    const sectors = this.editableSectors();
    // If an inline edit is active for a different sector, cancel it so we don't keep stale edit state
    try {
      const editingId = this.editingSectorId();
      if (editingId != null && editingId !== sector.sectorId) {
        this.cancelInlineEdit();
      }
    } catch (e) { /* ignore */ }
    
    if (addToSelection) {
      // Multi-selection with Ctrl
      const currentlySelected = this.selectedSectors();
      const isAlreadySelected = currentlySelected.some(s => s.sectorId === sector.sectorId);
      
      if (isAlreadySelected) {
        // Deselect this sector
        const newSelection = currentlySelected.filter(s => s.sectorId !== sector.sectorId);
        this.selectedSectors.set(newSelection);
        this.selectedSector.set(newSelection.length > 0 ? newSelection[0] : null);
      } else {
        // Add to selection
        const newSelection = [...currentlySelected, sector];
        this.selectedSectors.set(newSelection);
        this.selectedSector.set(sector);
      }
    } else {
      // Single selection (clear others)
      this.selectedSectors.set([sector]);
      this.selectedSector.set(sector);
    }
    
    // Update the isSelected property on all sectors
    const selectedIds = this.selectedSectors().map(s => s.sectorId);
    const updatedSectors = sectors.map(s => ({
      ...s,
      isSelected: selectedIds.includes(s.sectorId)
    }));
    this.editableSectors.set(updatedSectors);
    
    // Add this line to trigger a redraw
    this.markNeedsFullRender();

  // After the reactive effect triggers a full render, schedule label reposition.
  // setTimeout(0) lets the render effect run first.
  try { setTimeout(() => { this.repositionExternalLabels(); }, 0); } catch { /* ignore */ }
    
    console.log('Selected sectors count:', this.selectedSectors().length);
  }  
  deselectAll() {
    console.log('Deselecting all sectors');
    const sectors = this.editableSectors();
    const updatedSectors = sectors.map(s => ({
      ...s,
      isSelected: false
    }));
    this.editableSectors.set(updatedSectors);
    this.selectedSectors.set([]);
    this.selectedSector.set(null);
  // Cancel any inline editing when deselecting
  try { this.cancelInlineEdit(); } catch (e) { /* ignore */ }
    
    // Add this line to trigger a redraw
    this.markNeedsFullRender();
  }

  // Sector movement
  onSectorDragStart(sector: EditableSector) {
    console.log('Drag start for sector:', sector.name);
    if (!this.selectedSectors().some(s => s.sectorId === sector.sectorId)) {
      this.selectSector(sector, false);
    }
    const sectors = this.editableSectors();
    const selectedIds = this.selectedSectors().map(s => s.sectorId);
    const updatedSectors = sectors.map(s => ({
      ...s,
      isDragging: selectedIds.includes(s.sectorId)
    }));
    this.editableSectors.set(updatedSectors);
    // Store initial positions for relative movement (Konva handles scaling)
    this.initialDragPositions = new Map();
    this.selectedSectors().forEach(selectedSector => {
      const group = this.sectorGroups.get(selectedSector.sectorId!);
      if (group) {
        this.initialDragPositions.set(selectedSector.sectorId!, { x: group.x(), y: group.y() });
        group.moveToTop();
        const rect = group.findOne('.sector-rect') as Konva.Rect;
        if (rect) {
          rect.strokeWidth(4);
          rect.opacity(1);
          rect.shadowColor('rgba(33, 150, 243, 0.6)');
          rect.shadowBlur(20);
          rect.shadowOffsetX(8);
          rect.shadowOffsetY(8);
        }
      }
    });
    this.stage?.draw();
  }

  onSectorDragMove(draggedSector: EditableSector, draggedGroup: Konva.Group) {
    // Only move other selected groups, not the dragged group itself
    const draggedPos = draggedGroup.position();
    const initialDraggedPos = this.initialDragPositions.get(draggedSector.sectorId!);
    if (!initialDraggedPos) return;
    const deltaX = draggedPos.x - initialDraggedPos.x;
    const deltaY = draggedPos.y - initialDraggedPos.y;
    this.selectedSectors().forEach(selectedSector => {
      if (selectedSector.sectorId === draggedSector.sectorId) return; // skip dragged group
      const sectorGroup = this.sectorGroups.get(selectedSector.sectorId!);
      const sectorInitialPos = this.initialDragPositions.get(selectedSector.sectorId!);
      if (sectorGroup && sectorInitialPos) {
        let groupX = sectorInitialPos.x + deltaX;
        let groupY = sectorInitialPos.y + deltaY;
        
        // When snapping is enabled, ensure secondary dragged groups also align to grid
        const step = this.snapStep();
        if (step > 0) {
          groupX = Math.round(groupX / step) * step;
          groupY = Math.round(groupY / step) * step;
        }

        sectorGroup.position({
          x: groupX,
          y: groupY
        });
        sectorGroup.moveToTop();
        const rect = sectorGroup.findOne('.sector-rect') as Konva.Rect;
        if (rect) {
          rect.strokeWidth(4);
          rect.opacity(1);
          rect.shadowColor('rgba(33, 150, 243, 0.6)');
          rect.shadowBlur(20);
          rect.shadowOffsetX(8);
          rect.shadowOffsetY(8);
          const texts = sectorGroup.find('Text');
          texts.forEach(node => {
            (node as Konva.Text).opacity(1);
          });
        }
      }
    });
    // Don't redraw during drag - let Konva handle the smooth dragging
    // this.stage?.draw(); // Removed for performance - dragging is handled by Konva automatically
  }

  onSectorDragEnd(draggedSector: EditableSector, draggedGroup: Konva.Group) {
    // Use the actual group positions after drag
    const updatedSectors = this.editableSectors().map(s => {
      const isSelected = this.selectedSectors().some(selected => selected.sectorId === s.sectorId);
      if (isSelected) {
        const group = this.sectorGroups.get(s.sectorId!);
        if (group) {
          const pos = group.position();
          
          let finalX = pos.x;
          let finalY = pos.y;
          
          const step = this.snapStep();
          if (step > 0) {
            finalX = Math.round(finalX / step) * step;
            finalY = Math.round(finalY / step) * step;
          } else {
            finalX = Math.round(finalX);
            finalY = Math.round(finalY);
          }

          return {
            ...s,
            isDragging: false,
            // Ensure final saved position is clean
            position: { x: finalX, y: finalY }
          };
        }
      }
      return { ...s, isDragging: false };
    });
    this.editableSectors.set(updatedSectors);
    this.hasChanges.set(true);
    const newSelectedSectors = this.selectedSectors().map(selected => {
      const updated = updatedSectors.find(s => s.sectorId === selected.sectorId);
      return updated || selected;
    });
    this.selectedSectors.set(newSelectedSectors);
    // Update primary selected sector if it exists
    if (this.selectedSector()) {
      const updatedPrimary = updatedSectors.find(s => s.sectorId === this.selectedSector()?.sectorId);
      this.selectedSector.set(updatedPrimary || null);
    }
    this.selectedSectors().forEach(selectedSector => {
      const sectorGroup = this.sectorGroups.get(selectedSector.sectorId!);
      if (sectorGroup) {
        const rect = sectorGroup.findOne('.sector-rect') as Konva.Rect;
        const updatedSector = updatedSectors.find(s => s.sectorId === selectedSector.sectorId);
        if (rect && updatedSector) {
          rect.fill(this.getSectorColor(updatedSector));
          rect.stroke(this.getSectorStrokeColor(updatedSector));
          rect.strokeWidth(updatedSector.isSelected ? 3 : 2);
          rect.opacity(1);
          rect.shadowColor(updatedSector.isSelected ? 'rgba(33, 150, 243, 0.5)' : 'rgba(0, 0, 0, 0.3)');
          rect.shadowBlur(updatedSector.isSelected ? 20 : 10);
          rect.shadowOffsetX(5);
          rect.shadowOffsetY(5);
          const texts = sectorGroup.find('Text');
          texts.forEach(node => {
            const text = node as Konva.Text;
            text.fill('#fff');
            text.fontStyle('bold');
            text.opacity(1);
          });
        }
      }
    });
    this.initialDragPositions.clear();
    this.stage?.draw();
    console.log('Multi-sector drag completed');
  }
  // Sector rotation
  rotateSector(clockwise: boolean = true) {
    const selectedSectors = this.selectedSectors();
    if (selectedSectors.length === 0) return;

    const sectors = this.editableSectors();
    const rotationStep = clockwise ? 15 : -15;
    const selectedIds = selectedSectors.map(s => s.sectorId);
    
    const updatedSectors = sectors.map(s => {
      if (selectedIds.includes(s.sectorId)) {
        const newRotation = ((s.rotation ?? 0) + rotationStep) % 360;
        return { ...s, rotation: newRotation };
      }
      return s;
    });
    
    this.editableSectors.set(updatedSectors);
    
    // Update the selected sectors array with the rotated sectors
    const newSelectedSectors = selectedSectors.map(selected => {
      const updated = updatedSectors.find(s => s.sectorId === selected.sectorId);
      return updated || selected;
    });
    this.selectedSectors.set(newSelectedSectors);
    
    // Update primary selected sector if it exists
    if (this.selectedSector()) {
      const updatedPrimary = updatedSectors.find(s => s.sectorId === this.selectedSector()?.sectorId);
      this.selectedSector.set(updatedPrimary || null);
    }
    
  this.hasChanges.set(true );
  // Immediately update Konva visuals for all rotated sectors
  newSelectedSectors.forEach(s => this.updateKonvaForSector(s));
  }

  // Label rotation (only when in label edit mode)
  rotateLabel(clockwise: boolean = true) {
    const selectedSectors = this.selectedSectors();
    if (selectedSectors.length === 0 || this.editMode() !== 'labels') return;

    const sectors = this.editableSectors();
    const rotationStep = clockwise ? 15 : -15;
    const selectedIds = selectedSectors.map(s => s.sectorId);
    
    const updatedSectors = sectors.map(s => {
      if (selectedIds.includes(s.sectorId)) {
        const currentLabelRotation = s.labelRotation ?? 0;
        const newLabelRotation = (currentLabelRotation + rotationStep) % 360;
        return { ...s, labelRotation: newLabelRotation };
      }
      return s;
    });
    
    this.editableSectors.set(updatedSectors);
    
    // Update the selected sectors array with the rotated labels
    const newSelectedSectors = selectedSectors.map(selected => {
      const updated = updatedSectors.find(s => s.sectorId === selected.sectorId);
      return updated || selected;
    });
    this.selectedSectors.set(newSelectedSectors);
    
    // Update primary selected sector if it exists
    if (this.selectedSector()) {
      const updatedPrimary = updatedSectors.find(s => s.sectorId === this.selectedSector()?.sectorId);
      this.selectedSector.set(updatedPrimary || null);
    }
    
    this.hasChanges.set(true);
    // Immediately update Konva visuals for all rotated labels
    newSelectedSectors.forEach(s => this.updateKonvaForSector(s));
  }

  // Change label font size (only when in label edit mode)
  changeLabelFontSize(increase: boolean = true) {
    const selectedSectors = this.selectedSectors();
    if (selectedSectors.length === 0 || this.editMode() !== 'labels') return;

    const sectors = this.editableSectors();
    const fontSizeStep = increase ? 2 : -2;
    const selectedIds = selectedSectors.map(s => s.sectorId);
    
    const updatedSectors = sectors.map(s => {
      if (selectedIds.includes(s.sectorId)) {
        const currentFontSize = s.labelFontSize ?? 16;
        const newFontSize = Math.max(8, Math.min(48, currentFontSize + fontSizeStep)); // Clamp between 8 and 48
        return { ...s, labelFontSize: newFontSize };
      }
      return s;
    });
    
    this.editableSectors.set(updatedSectors);
    
    // Update the selected sectors array with the new font sizes
    const newSelectedSectors = selectedSectors.map(selected => {
      const updated = updatedSectors.find(s => s.sectorId === selected.sectorId);
      return updated || selected;
    });
    this.selectedSectors.set(newSelectedSectors);
    
    // Update primary selected sector if it exists
    if (this.selectedSector()) {
      const updatedPrimary = updatedSectors.find(s => s.sectorId === this.selectedSector()?.sectorId);
      this.selectedSector.set(updatedPrimary || null);
    }
    
    this.hasChanges.set(true);
    // Immediately update Konva visuals for all sectors with changed font sizes
    newSelectedSectors.forEach(s => this.updateKonvaForSector(s));
  }

  // Add new sector
  addNewSector() {
    console.log('Adding new sector...');
    const sectors = this.editableSectors();
    // Determine next order number as max of existing orderNumbers + 1
    const maxOrder = sectors.reduce((m, s) => Math.max(m, s.orderNumber ?? 0), 0);
    const nextOrderNumber = maxOrder + 1;
    const newSector: EditableSector = {
      sectorId: -1,
      name: `Sector ${sectors.length + 1}`,
      orderNumber: nextOrderNumber,
      position: { x: 200, y: 200 },
      numberOfSeats: 0,
      priceCategory: 'Standard',
      status: Sector.StatusEnum.Active,
      isSelected: true,
      isDragging: false,
      rotation: 0
    };

    // Deselect all others and add new sector
    const updatedSectors = sectors.map(s => ({ ...s, isSelected: false }));
    updatedSectors.push(newSector);
    
    this.editableSectors.set(updatedSectors);
    this.selectedSector.set(newSector);
    this.hasChanges.set(true);
  // Ensure the canvas renders the new sector immediately
  this.markNeedsFullRender();
    console.log('New sector added:', newSector);
  }
  // Delete sector
  deleteSector() {
    const selectedSectors = this.selectedSectors();
    console.log('deleteSector called, selectedSectors:', selectedSectors);
    if (selectedSectors.length === 0) return;

    const paramName = selectedSectors.length === 1 ? (selectedSectors[0].name ?? this.translate.instant('VENUES.MAP.SECTORS')) : `${selectedSectors.length} ${this.translate.instant('VENUES.MAP.SECTORS')}`;
    this.confirmationDialog.confirm({
      title: this.translate.instant('VENUES.MAP.DIALOG.DELETE_SECTOR_TITLE'),
      message: this.translate.instant('VENUES.MAP.DIALOG.DELETE_SECTOR_MSG', { name: paramName }),
      confirmButtonText: this.translate.instant('VENUES.MAP.DELETE_SECTOR'),
      cancelButtonText: this.translate.instant('VENUES.MAP.CANCEL'),
      confirmButtonColor: 'warn',
      icon: 'delete_forever'
    })
      .subscribe(async confirmed => {
        console.log('Confirmation dialog result:', confirmed);
        if (confirmed) {
          const sectors = this.editableSectors();
          const selectedIds = selectedSectors.map(s => s.sectorId);
          const venueId = this.venueId();
          let errorOccurred = false;
          for (const sector of selectedSectors) {
            // Only call API for persisted sectors (not temp ones)
            if (venueId && sector.sectorId && !(sector.sectorId === -1) ) {
              try {
                await firstValueFrom(this.venueApi.deleteSector(venueId, sector.sectorId));
                console.log('Deleted sector from API:', sector.sectorId);
              } catch (err) {
                errorOccurred = true;
                console.error('Failed to delete sector from API:', sector.sectorId, err);
              }
            }
          }
          // Remove from local state regardless (optimistic update)
          const updatedSectors = sectors.filter(s => !selectedIds.includes(s.sectorId));
          this.editableSectors.set(updatedSectors);
          this.selectedSectors.set([]);
          this.selectedSector.set(null);
                   this.hasChanges.set(true);
          // Recalculate sequential order numbers after deletion so there are no gaps
          this.recountSectorOrders();
          this.renderSectors(); // Force canvas update after deletion
          console.log('Sector(s) deleted:', selectedIds);
          if (errorOccurred) {
            this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.SECTORS_DELETE_PARTIAL'), this.translate.instant('BUTTON.CLOSE'), { duration: 4000, horizontalPosition: 'center', verticalPosition: 'top' });
          } else {
            this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.SECTORS_DELETED'), this.translate.instant('BUTTON.CLOSE'), { duration: 2000, horizontalPosition: 'center', verticalPosition: 'top' });
          }
        }
      });
  }

  // Sector operations
  duplicateSector() {
    const selectedSectors = this.selectedSectors();
    if (selectedSectors.length === 0) return;

    // Prevent duplicating sectors that have not been persisted yet.
    // Unsaved sectors use sectorId === -1 (created locally) or may have no id.
    const unsaved = selectedSectors.filter(s => s.sectorId == null || s.sectorId === -1);
    if (unsaved.length > 0) {
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.DUPLICATE_UNSAVED'), this.translate.instant('BUTTON.CLOSE'), { duration: 4000, horizontalPosition: 'center', verticalPosition: 'top' });
      return;
    }

    const sectors = this.editableSectors();
    // Determine starting order number the same way addNewSector does
    const maxOrder = sectors.reduce((m, s) => Math.max(m, s.orderNumber ?? 0), 0);
    let nextOrderNumber = maxOrder + 1;

    const newSectors: EditableSector[] = [];

    selectedSectors.forEach((selectedSector, index) => {
      const duplicatedSector: EditableSector = {
        ...selectedSector,
        sectorId: -1,
        name: `${selectedSector.name} Copy`,
        orderNumber: nextOrderNumber++,
        position: {
          x: (selectedSector.position?.x ?? 0) + 50,
          y: (selectedSector.position?.y ?? 0) + 50
        },
  isSelected: false,
  isDragging: false,
  // remember where this sector was duplicated from so backend can clone seats/rows
  // keep as a runtime-only property; it's not part of the Sector interface
  duplicatedFromSectorId: selectedSector.sectorId
      };
      newSectors.push(duplicatedSector);
    });

    this.editableSectors.set([...sectors, ...newSectors]);
    this.hasChanges.set(true);
  // Ensure duplicated sectors appear immediately
  this.markNeedsFullRender();
    
    console.log(`Duplicated ${selectedSectors.length} sectors`);
  }

  /**
   * Return true when duplicating is allowed for the current selection.
   * Disallow duplication when no sectors selected or any selected sector is unsaved (sectorId == null or -1).
   */
  canDuplicateSelectedSectors(): boolean {
    const selected = this.selectedSectors() || [];
    if (!selected || selected.length === 0) return false;
    // If any selected sector is temporary/unsaved (sectorId null/undefined or -1), disallow duplication
    return selected.every(s => s.sectorId != null && s.sectorId !== -1);
  }
  // Allocation helpers for reservation mode (stubs)
  public getMapImageDataUrl(): string | null {
    if (!this.stage) return null;
    
    // Temporarily hide grid lines for export
    const gridLines = this.layer ? this.layer.find('.grid-line') : [];
    const wasVisibleMap = new Map<any, boolean>();
    gridLines.forEach(line => {
      wasVisibleMap.set(line, line.visible());
      line.visible(false);
    });
    
    const dataUrl = this.stage.toDataURL({ pixelRatio: 2 });
    
    // Restore grid lines visibility
    gridLines.forEach(line => {
      line.visible(wasVisibleMap.get(line) ?? true);
    });
    
    return dataUrl;
  }

  public allocateAll(): void {
    if (this.mode !== 'reservation') return;
    console.log('allocateAll called');
    const eventId = this.eventData?.eventId ?? this.eventId();
    if (!eventId) {
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.NO_EVENT_CONTEXT'), this.translate.instant('BUTTON.CLOSE'), { duration: 3000, horizontalPosition: 'center', verticalPosition: 'top' });
      return;
    }

    if (!this.layer) {
      console.warn('No konva layer available for allocation');
      return;
    }

    const participants = this.participants() || [];
    if (!participants || participants.length === 0) {
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.NO_PARTICIPANTS_ALLOCATE'), this.translate.instant('BUTTON.CLOSE'), { duration: 2000, horizontalPosition: 'center', verticalPosition: 'top' });
      return;
    }

    // Build helper maps and a flat ordered seat list to avoid repeated nested loops
    const sectors = (this.editableSectors() || []).slice().sort((a, b) => {
      const ao = (a.orderNumber ?? Number.MAX_SAFE_INTEGER);
      const bo = (b.orderNumber ?? Number.MAX_SAFE_INTEGER);
      if (ao !== bo) return ao - bo;
      const aid = a.sectorId ?? 0;
      const bid = b.sectorId ?? 0;
      if (aid !== bid) return aid - bid;
      const an = a.name ?? '';
      const bn = b.name ?? '';
      return an.localeCompare(bn);
    });

    const isSeatForFar = (seat: Konva.Circle) => {
      try { return Boolean(seat.getAttr('forFar') || seat.getAttr('allocatedForFar') || seat.getAttr('isForFar')); } catch (e) { return false; }
    };

    // Flatten seats in sector order to a single array for efficient scanning
    const flatSeats: { seat: Konva.Circle; seatId: number }[] = [];
    for (const sector of sectors) {
      const seats = this.sectorSeats.get(sector.sectorId!);
      if (!seats || seats.length === 0) continue;
      for (const s of seats) {
        const sid = s.getAttr('seatId') as number | undefined;
        if (!sid) continue;
        flatSeats.push({ seat: s, seatId: sid });
      }
    }

    if (flatSeats.length === 0) {
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.NO_SEATS_ALLOC'), this.translate.instant('BUTTON.CLOSE'), { duration: 2500, horizontalPosition: 'center', verticalPosition: 'top' });
      return;
    }

    // effectiveAssignment contains current owner for each seat considering reservationData and pendingMap
    const effectiveAssignment = new Map<number, number | null>();
    (this.reservationData || []).forEach(r => { if (r.seatId != null) effectiveAssignment.set(r.seatId, r.participantId ?? null); });
    this.pendingReservationMap.forEach(p => { if (p.seatId != null && Object.prototype.hasOwnProperty.call(p, 'participantId')) effectiveAssignment.set(p.seatId, p.participantId === undefined ? null : p.participantId); });

    // reservedCount tracks how many seats each participant currently has (effective)
    const reservedCount = new Map<number, number>();
    effectiveAssignment.forEach((pid) => { if (pid != null) reservedCount.set(pid, (reservedCount.get(pid) || 0) + 1); });

    // map reservation id by seat for change records
    const reservationIdBySeat = new Map<number, number>();
    (this.reservationData || []).forEach(r => { if (r.seatId != null && r.id != null) reservationIdBySeat.set(r.seatId, r.id); });

    let totalAllocated = 0;

    // For each participant, walk the flatSeats and allocate until their ticket quota is met
    for (const p of participants) {
      const pid = p.participantId;
      if (pid == null) continue;
      const tickets = Number(p.allTicketCount) || 0;
      const already = reservedCount.get(pid) || 0;
      let needed = Math.max(0, tickets - already);
      if (needed <= 0) continue;

      for (const entry of flatSeats) {
        if (needed <= 0) break;
        try {
          const seat = entry.seat;
          const seatId = entry.seatId;
          const eff = effectiveAssignment.get(seatId);
          if (eff != null) continue; // already allocated
          if (isSeatForFar(seat)) continue; // skip far seats

          // assign visually and update effective maps
          seat.setAttr('participantId', pid);
          seat.fill(this.getParticipantColor(pid));
          effectiveAssignment.set(seatId, pid);
          reservedCount.set(pid, (reservedCount.get(pid) || 0) + 1);

          const originalPid = seat.getAttr('originalParticipantId') as number | null | undefined;
          const reservationId = reservationIdBySeat.get(seatId) ?? undefined;
          this.addPendingReservationChange({ id: reservationId, eventId, participantId: pid, seatId, oldParticipantId: originalPid ?? undefined }, { skipRefresh: true });

          needed--;
          totalAllocated++;
        } catch (e) {
          console.error('Allocation error for a seat', e);
          continue;
        }
      }
    }

    if (totalAllocated > 0) {
      this.refreshSectorAllocationLabels();
      this.layer.batchDraw();
      this.hasReservationChanges.set(true);
      this.pendingCountSignal.set(this.pendingReservationChanges.length);
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.ALLOCATED_PENDING', { count: totalAllocated }), this.translate.instant('BUTTON.CLOSE'), { duration: 3000, horizontalPosition: 'center', verticalPosition: 'top' });
      try { this.createAllocationOverlays(); } catch (e) { /* ignore */ }
    } else {
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.NO_SUITABLE_SEATS'), this.translate.instant('BUTTON.CLOSE'), { duration: 2500, horizontalPosition: 'center', verticalPosition: 'top' });
    }
  }

  public async clearAllAllocations(): Promise<void> {
    if (this.mode !== 'reservation') return;
    console.log('clearAllAllocations called');

    const eventId = this.eventData?.eventId ?? this.eventId();
    if (!eventId) {
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.NO_EVENT_CONTEXT_CLEAR'), this.translate.instant('BUTTON.CLOSE'), { duration: 3000, horizontalPosition: 'center', verticalPosition: 'top' });
      return;
    }

    // Confirm destructive action with the user
    const confirmed = await firstValueFrom(this.confirmationDialog.confirm({
      title: this.translate.instant('VENUES.MAP.DIALOG.CLEAR_ALL_TITLE'),
      message: this.translate.instant('VENUES.MAP.DIALOG.CLEAR_ALL_MSG'),
      confirmButtonText: this.translate.instant('VENUES.MAP.CLEAR_ALL'),
      cancelButtonText: this.translate.instant('VENUES.MAP.CANCEL')
    }));

    if (!confirmed) return;

    if (!this.layer) return;

    // Collect all seats and emit a reservation change for each currently assigned seat
    const allSeats: Konva.Circle[] = [];
    this.sectorSeats.forEach(seats => allSeats.push(...seats));

    const isBlockedSelected = this.isBlockedSelected();
    let anyChanged = false;
  allSeats.forEach(seat => {
      try {
        const currentPid = seat.getAttr('participantId') as number | null | undefined;
        const originalPid = seat.getAttr('originalParticipantId') as number | null | undefined;
        const seatId = seat.getAttr('seatId') as number | undefined;
        if (!seatId) return;
        if (currentPid == null) return; // nothing to clear

        // Clear blocked seats only if "Blocked" item is selected
        if (currentPid === this.BLOCKED_PARTICIPANT_ID && !isBlockedSelected) {
          return;
        }

        // Determine reservation id similar to single-seat handler
        let reservationId: number | undefined;
        if (originalPid) reservationId = this.findReservationIdForParticipantSeat(originalPid, seatId);
        if (!reservationId && currentPid) reservationId = this.findReservationIdForParticipantSeat(currentPid, seatId);
        if (!reservationId) reservationId = this.findReservationIdForSeat(seatId);

        // Update visual state locally first (unassign seat), then add pending change so tracking reads new state
        seat.setAttr('participantId', null);
        this.updateSeatAppearance(seat, null);
        // this.layer!.batchDraw(); // Batch draw is called at the end if anyChanged

        this.addPendingReservationChange({ id: reservationId, eventId, seatId, oldParticipantId: originalPid ?? currentPid }, { skipRefresh: true });
        anyChanged = true;
      } catch (e) {
        console.error('Failed to clear allocation for a seat', e);
      }
    });

    if (anyChanged) {
      // Single refresh after batch changes
      this.refreshSectorAllocationLabels();
      this.layer.batchDraw();
      this.hasReservationChanges.set(true);
      this.pendingCountSignal.set(this.pendingReservationChanges.length);
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.ALL_CLEARED_PENDING'), this.translate.instant('BUTTON.CLOSE'), { duration: 3000, horizontalPosition: 'center', verticalPosition: 'top' });
      // Refresh overlays immediately when seats are hidden (zoomed out)
      try {
        this.createAllocationOverlays();
      } catch (e) { /* ignore overlay refresh errors */ }
    } else {
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.NO_ALLOCATIONS_CLEAR'), this.translate.instant('BUTTON.CLOSE'), { duration: 2000, horizontalPosition: 'center', verticalPosition: 'top' });
    }
  }

  public allocateSelected(reverseRows: boolean = false): void {
    if (this.mode !== 'reservation') return;
    console.log('allocateSelected called', { reverseRows });

    const eventId = this.eventData?.eventId ?? this.eventId();
    if (!eventId) {
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.NO_EVENT_CONTEXT'), this.translate.instant('BUTTON.CLOSE'), { duration: 3000, horizontalPosition: 'center', verticalPosition: 'top' });
      return;
    }

    if (!this.layer) {
      console.warn('No konva layer available for allocation');
      return;
    }

    const selectedSectors = this.selectedSectors() || [];
    const selectedParticipantId = this.selectedParticipantId();

    // If nothing selected, inform the user
    if ((!selectedSectors || selectedSectors.length === 0) && (selectedParticipantId == null)) {
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.SELECT_PARTICIPANT_OR_SECTOR'), this.translate.instant('BUTTON.CLOSE'), { duration: 3000, horizontalPosition: 'center', verticalPosition: 'top' });
      return;
    }

    // Determine target sectors: selected sectors if present, otherwise all sectors
    let targetSectors: EditableSector[] = [];
    if (selectedSectors && selectedSectors.length > 0) {
      targetSectors = selectedSectors.slice();
    } else {
      targetSectors = (this.editableSectors() || []).slice();
    }

    // Determine participants to allocate: single selected participant or all participants
    let participantsToAllocate: Participant[] = [];
    const isBlockedAllocation = (selectedParticipantId === this.BLOCKED_PARTICIPANT_ID);

    if (!isBlockedAllocation) {
      if (selectedParticipantId != null) {
        const p = this.participants().find(x => x.participantId === selectedParticipantId);
        if (!p) {
          this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.PARTICIPANT_NOT_FOUND'), this.translate.instant('BUTTON.CLOSE'), { duration: 2500, horizontalPosition: 'center', verticalPosition: 'top' });
          return;
        }
        participantsToAllocate = [p];
      } else {
        participantsToAllocate = this.participants() || [];
      }

      if (!participantsToAllocate || participantsToAllocate.length === 0) {
        this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.NO_PARTICIPANTS_ALLOCATE'), this.translate.instant('BUTTON.CLOSE'), { duration: 2000, horizontalPosition: 'center', verticalPosition: 'top' });
        return;
      }
    }

    // Helper to determine if a seat is marked as allocated/forFar (support a few attribute names)
    const isSeatForFar = (seat: Konva.Circle) => {
      try {
        return Boolean(seat.getAttr('forFar') || seat.getAttr('allocatedForFar') || seat.getAttr('isForFar'));
      } catch (e) {
        return false;
      }
    };

    let totalAllocated = 0;

    // Order sectors by explicit orderNumber first so allocations start from lowest-order
    // sectors, then fall back to sectorId and name for deterministic ties.
    const sectorsOrdered = targetSectors.slice().sort((a, b) => {
      const ao = (a.orderNumber ?? Number.MAX_SAFE_INTEGER);
      const bo = (b.orderNumber ?? Number.MAX_SAFE_INTEGER);
      if (ao !== bo) return ao - bo;
      const aid = a.sectorId ?? 0;
      const bid = b.sectorId ?? 0;
      if (aid !== bid) return aid - bid;
      const an = a.name ?? '';
      const bn = b.name ?? '';
      return an.localeCompare(bn);
    });

    if (isBlockedAllocation) {
      // Block all unallocated seats in the target sectors
      for (const sector of sectorsOrdered) {
        let seats = this.sectorSeats.get(sector.sectorId!) || [];
        if (seats.length === 0) continue;

        if (reverseRows) {
          // Group by row and reverse row order
          const seatsByRow = new Map<number, Konva.Circle[]>();
          const rowIds: number[] = [];
          seats.forEach(s => {
            const rowId = s.getAttr('seatRowId') as number;
            if (!seatsByRow.has(rowId)) {
              seatsByRow.set(rowId, []);
              rowIds.push(rowId);
            }
            seatsByRow.get(rowId)!.push(s);
          });
          // Flatten back with reversed rowIds
          seats = rowIds.reverse().flatMap(rowId => seatsByRow.get(rowId)!);
        }

        for (const seat of seats) {
          try {
            const seatId = seat.getAttr('seatId') as number | undefined;
            if (!seatId) continue;

            // Skip seats already assigned
            const effectivePending = this.pendingReservationMap.get(seatId);
            const effectivePid = (effectivePending && Object.prototype.hasOwnProperty.call(effectivePending, 'participantId')) ? (effectivePending as any).participantId : seat.getAttr('participantId');
            if (effectivePid != null) continue;

            // Skip seats marked for far allocation
            if (isSeatForFar(seat)) continue;

            // Assign to blocked
            const pid = this.BLOCKED_PARTICIPANT_ID;
            seat.setAttr('participantId', pid);
            this.updateSeatAppearance(seat, pid);

            // Determine reservation id and original participant for change record
            const originalPid = seat.getAttr('originalParticipantId') as number | null | undefined;
            let reservationId: number | undefined;
            if (originalPid) reservationId = this.findReservationIdForParticipantSeat(originalPid, seatId);
            if (!reservationId) reservationId = this.findReservationIdForSeat(seatId);

            this.addPendingReservationChange({ id: reservationId, eventId, participantId: pid, seatId, oldParticipantId: originalPid ?? undefined }, { skipRefresh: true });

            totalAllocated++;
          } catch (e) {
            console.error('Allocation error for a seat', e);
            continue;
          }
        }
      }
    } else {
      // Iterate participants and allocate within the chosen sectors only
      for (const p of participantsToAllocate) {
        const pid = p.participantId;
        const tickets = Number(p.allTicketCount) || 0;
        const alreadyReserved = this.getReservedSeatsForParticipant(p);
        let needed = Math.max(0, tickets - alreadyReserved);
        if (needed <= 0) continue;

        for (const sector of sectorsOrdered) {
          if (needed <= 0) break;
          let seats = this.sectorSeats.get(sector.sectorId!) || [];
          if (seats.length === 0) continue;

          if (reverseRows) {
            // Group by row and reverse row order
            const seatsByRow = new Map<number, Konva.Circle[]>();
            const rowIds: number[] = [];
            seats.forEach(s => {
              const rowId = s.getAttr('seatRowId') as number;
              if (!seatsByRow.has(rowId)) {
                seatsByRow.set(rowId, []);
                rowIds.push(rowId);
              }
              seatsByRow.get(rowId)!.push(s);
            });
            // Flatten back with reversed rowIds
            seats = rowIds.reverse().flatMap(rowId => seatsByRow.get(rowId)!);
          }

          for (const seat of seats) {
            if (needed <= 0) break;
            try {
            
              const seatId = seat.getAttr('seatId') as number | undefined;
              if (!seatId) continue;

              // Skip seats already assigned (effective assignment considers pending map)
              const effectivePending = this.pendingReservationMap.get(seatId);
              const effectivePid = (effectivePending && Object.prototype.hasOwnProperty.call(effectivePending, 'participantId')) ? (effectivePending as any).participantId : seat.getAttr('participantId');
              if (effectivePid != null) continue;

              // Skip seats marked for far allocation
              if (isSeatForFar(seat)) continue;

              // Assign visually first
              seat.setAttr('participantId', pid);
              this.updateSeatAppearance(seat, pid);

              // Determine reservation id and original participant for change record
              const originalPid = seat.getAttr('originalParticipantId') as number | null | undefined;
              let reservationId: number | undefined;
              if (originalPid) reservationId = this.findReservationIdForParticipantSeat(originalPid, seatId);
              if (!reservationId) reservationId = this.findReservationIdForSeat(seatId);

              // Add pending change (parent will persist on save) - skip per-seat refresh
              this.addPendingReservationChange({ id: reservationId, eventId, participantId: pid, seatId, oldParticipantId: originalPid ?? undefined }, { skipRefresh: true });

              needed--;
              totalAllocated++;
            } catch (e) {
              console.error('Allocation error for a seat', e);
              continue;
            }
          }
        }
      }
    }

    if (totalAllocated > 0) {
      // Single refresh after bulk allocations
      this.refreshSectorAllocationLabels();
      this.layer.batchDraw();
      this.hasReservationChanges.set(true);
      this.pendingCountSignal.set(this.pendingReservationChanges.length);
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.ALLOCATED_PENDING', { count: totalAllocated }), this.translate.instant('BUTTON.CLOSE'), { duration: 3000, horizontalPosition: 'center', verticalPosition: 'top' });
    } else {
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.NO_SUITABLE_SEATS'), this.translate.instant('BUTTON.CLOSE'), { duration: 2500, horizontalPosition: 'center', verticalPosition: 'top' });
    }
  }

  /**
   * Clear allocations only for seats inside the currently selected sectors.
   * Prompts for confirmation before making pending unassignments.
   */
  public async clearSelectedAllocations(): Promise<void> {
    if (this.mode !== 'reservation') return;
    console.log('clearSelectedAllocations called');

    const eventId = this.eventData?.eventId ?? this.eventId();
    if (!eventId) {
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.NO_EVENT_CONTEXT_CLEAR'), this.translate.instant('BUTTON.CLOSE'), { duration: 3000, horizontalPosition: 'center', verticalPosition: 'top' });
      return;
    }

    if (!this.layer) return;

    const selected = this.selectedSectors() || [];
    const selectedParticipantId = this.selectedParticipantId();

    // If nothing selected, inform the user per requirement
    if ((!selected || selected.length === 0) && (selectedParticipantId == null)) {
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.SELECT_TO_CLEAR'), this.translate.instant('BUTTON.CLOSE'), { duration: 3000, horizontalPosition: 'center', verticalPosition: 'top' });
      return;
    }

    // Build confirmation prompt text depending on selection
    let title = this.translate.instant('DIALOG.CLEAR_ALLOCATIONS_TITLE');
    let message = '';
    if (selected && selected.length > 0 && selectedParticipantId != null) {
      if (selectedParticipantId === this.BLOCKED_PARTICIPANT_ID) {
        title = this.translate.instant('DIALOG.CLEAR_BLOCKED_TITLE');
        message = this.translate.instant('DIALOG.CLEAR_BLOCKED_SECTORS_MSG');
      } else {
        const participant = this.participants().find(p => p.participantId === selectedParticipantId);
        const pname = participant?.name ?? `#${selectedParticipantId}`;
        title = this.translate.instant('DIALOG.CLEAR_SELECTED_TITLE');
        message = this.translate.instant('DIALOG.CLEAR_PARTICIPANT_SECTORS_MSG', { name: pname });
      }
    } else if (selected && selected.length > 0) {
      title = this.translate.instant('DIALOG.CLEAR_SELECTED_TITLE');
      message = this.translate.instant('DIALOG.CLEAR_SECTORS_MSG');
    } else if (selectedParticipantId != null) {
      if (selectedParticipantId === this.BLOCKED_PARTICIPANT_ID) {
        title = this.translate.instant('DIALOG.CLEAR_BLOCKED_TITLE');
        message = this.translate.instant('DIALOG.CLEAR_BLOCKED_VENUE_MSG');
      } else {
        const participant = this.participants().find(p => p.participantId === selectedParticipantId);
        const pname = participant?.name ?? `#${selectedParticipantId}`;
        title = this.translate.instant('DIALOG.CLEAR_PARTICIPANT_TITLE');
        message = this.translate.instant('DIALOG.CLEAR_PARTICIPANT_VENUE_MSG', { name: pname });
      }
    }

    // Confirm destructive action with the user
    const confirmed = await firstValueFrom(this.confirmationDialog.confirm({
      title,
      message,
      confirmButtonText: this.translate.instant('DIALOG.YES_CLEAR'),
      cancelButtonText: this.translate.instant('DIALOG.KEEP')
    }));

    if (!confirmed) return;

    // Collect seats based on selection: selected sectors if provided, otherwise all seats
    const seatsToConsider: Konva.Circle[] = [];
    if (selected && selected.length > 0) {
      for (const s of selected) {
        const seats = this.sectorSeats.get(s.sectorId!);
        if (seats && seats.length > 0) seatsToConsider.push(...seats);
      }
    } else {
      this.sectorSeats.forEach(seats => seatsToConsider.push(...seats));
    }

    // Filter seats when a participant is selected: only clear seats assigned to that participant
    const seatsToClear = seatsToConsider.filter(seat => {
      try {
        const currentPid = seat.getAttr('participantId') as number | null | undefined;
        if (selectedParticipantId != null) {
          return currentPid === selectedParticipantId;
        }
        // If no participant is selected, clear all assigned seats EXCEPT blocked seats
        // (Blocked seats are only cleared if Blocked is explicitly selected)
        if (currentPid === this.BLOCKED_PARTICIPANT_ID) {
          return false;
        }
        return currentPid != null;
      } catch (e) {
        return false;
      }
    });

    if (!seatsToClear || seatsToClear.length === 0) {
      if (selectedParticipantId != null) {
        this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.NO_ALLOCATIONS_CLEAR_PARTICIPANT'), this.translate.instant('BUTTON.CLOSE'), { duration: 2500, horizontalPosition: 'center', verticalPosition: 'top' });
      } else {
        this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.NO_ALLOCATIONS_CLEAR_SCOPE'), this.translate.instant('BUTTON.CLOSE'), { duration: 2000, horizontalPosition: 'center', verticalPosition: 'top' });
      }
      return;
    }

    let anyChanged = false;
  seatsToClear.forEach(seat => {
      try {
        const currentPid = seat.getAttr('participantId') as number | null | undefined;
        const originalPid = seat.getAttr('originalParticipantId') as number | null | undefined;
        const seatId = seat.getAttr('seatId') as number | undefined;
        if (!seatId) return;
        if (currentPid == null) return; // nothing to clear

        // Determine reservation id similar to clearAllAllocations
        let reservationId: number | undefined;
        if (originalPid) reservationId = this.findReservationIdForParticipantSeat(originalPid, seatId);
        if (!reservationId) reservationId = this.findReservationIdForParticipantSeat(currentPid, seatId);
        if (!reservationId) reservationId = this.findReservationIdForSeat(seatId);

        // Update visual state (unassign seat), then add pending change so tracker reads new state
        seat.setAttr('participantId', null);
        this.updateSeatAppearance(seat, null);

        // Use skipRefresh to coalesce UI updates during bulk operations
        this.addPendingReservationChange({ id: reservationId, eventId, seatId, oldParticipantId: originalPid ?? currentPid }, { skipRefresh: true });
        anyChanged = true;
      } catch (e) {
        console.error('Failed to clear allocation for a selected seat', e);
      }
    });

    if (anyChanged) {
      // Single refresh after batch changes
      this.refreshSectorAllocationLabels();
      this.layer.batchDraw();
      this.hasReservationChanges.set(true);
      this.pendingCountSignal.set(this.pendingReservationChanges.length);
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.ALLOCATIONS_CLEARED'), this.translate.instant('BUTTON.CLOSE'), { duration: 3000, horizontalPosition: 'center', verticalPosition: 'top' });
      // Refresh overlays to reflect cleared allocations when seats are hidden
      try { this.createAllocationOverlays(); } catch (e) { /* ignore */ }
    } else {
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.NO_ALLOCATIONS_CHANGED'), this.translate.instant('BUTTON.CLOSE'), { duration: 2000, horizontalPosition: 'center', verticalPosition: 'top' });
    }
  }

  // Save and Cancel operations
  async saveChanges() {
    if (this.saving()) return;
    
    // Handle reservation mode differently
    if (this.mode === 'reservation') {
      if (!this.hasReservationChanges()) return;
      await this.saveReservationChanges();
      return;
    }
    // Original venue editing logic
    if (!this.hasChanges()) return;
    
    const venueId = this.venueId();
    if (!venueId) return;

    try {
      this.saving.set(true);
      console.log('Saving venue changes...');

      // 1. Save Venue Details (Size) if changed
      const currentVenue = this.venue();
      const currentWidth = this.baseCanvasWidth();
      const currentHeight = this.baseCanvasHeight();
      
      const originalWidth = currentVenue?.size?.width ?? 3000;
      const originalHeight = currentVenue?.size?.height ?? 1500;

      if (currentVenue && (currentWidth !== originalWidth || currentHeight !== originalHeight)) {
        const updatePayload: VenueInput = {
          name: currentVenue.name,
          country: currentVenue.country,
          city: currentVenue.city,
          address: currentVenue.address,
          description: currentVenue.description,
          size: {
            width: currentWidth,
            height: currentHeight
          }
        };

        await firstValueFrom(this.venueApi.updateVenue(venueId, updatePayload));
        console.log('Venue size updated');
      }

      // Only save sectors that are new or have actual changes compared to the original snapshot
      const originalMap = new Map<number, Sector>();
      if (this.originalSectorsSnapshot && Array.isArray(this.originalSectorsSnapshot)) {
        this.originalSectorsSnapshot.forEach(s => {
          if (s && typeof s.sectorId === 'number') originalMap.set(s.sectorId, s);
        });
      }

      const isSectorDifferent = (s: EditableSector, o?: Sector): boolean => {
        if (!o) return true; // no original -> treat as new/changed
        // Compare basic editable fields. Expand if you allow editing more.
        if ((s.name ?? '') !== (o.name ?? '')) return true;
        if ((s.orderNumber ?? null) !== (o.orderNumber ?? null)) return true;
        const sx = s.position?.x ?? null;
        const sy = s.position?.y ?? null;
        const ox = o.position?.x ?? null;
        const oy = o.position?.y ?? null;
        if (sx !== ox || sy !== oy) return true;
        if ((s.rotation ?? 0) !== (o.rotation ?? 0)) return true;
        if ((s.priceCategory ?? '') !== (o.priceCategory ?? '')) return true;
        if ((s.status ?? '') !== (o.status ?? '')) return true;
        // Check label position changes
        const slx = s.labelPosition?.x ?? null;
        const sly = s.labelPosition?.y ?? null;
        const olx = o.labelPosition?.x ?? null;
        const oly = o.labelPosition?.y ?? null;
        if (slx !== olx || sly !== oly) return true;
        // Check label rotation changes
        if ((s.labelRotation ?? 0) !== (o.labelRotation ?? 0)) return true;
        // Check label font size changes
        if ((s.labelFontSize ?? 16) !== (o.labelFontSize ?? 16)) return true;
        // seats/rows deep-diff is intentionally omitted for performance; include if needed
        return false;
      };

      for (const sector of this.editableSectors()) {
        if (sector.sectorId === -1) {
          // Create new sector
          const sectorInput: any = {
            name: sector.name ?? '',
            orderNumber: sector.orderNumber,
            position: sector.position,
            rotation: sector.rotation,
            priceCategory: sector.priceCategory,
            status: sector.status,
            labelPosition: sector.labelPosition ?? undefined,
            labelRotation: sector.labelRotation ?? 0,
            labelFontSize: sector.labelFontSize ?? 16
          };
          // If this sector was created by duplication, let backend clone rows/seats atomically
          if ((sector as any).duplicatedFromSectorId) {
            sectorInput.sourceSectorId = (sector as any).duplicatedFromSectorId;
          }
          await firstValueFrom(this.venueApi.addSector(venueId, sectorInput));
        } else {
          const original = originalMap.get(sector.sectorId!);
          if (!isSectorDifferent(sector, original)) {
            // skip unchanged sector
            continue;
          }
          // Update existing sector properties
          const sectorInput = {
            name: sector.name ?? '',
            orderNumber: sector.orderNumber,
            position: sector.position,
            rotation: sector.rotation,
            priceCategory: sector.priceCategory,
            status: sector.status,
            labelPosition: sector.labelPosition ?? undefined,
            labelRotation: sector.labelRotation ?? 0,
            labelFontSize: sector.labelFontSize ?? 16
          };
          await firstValueFrom(this.venueApi.updateSector(venueId, sector.sectorId!, sectorInput));
        }
      }

      this.hasChanges.set(false);
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.CHANGES_SAVED'), this.translate.instant('BUTTON.CLOSE'), {
        duration: 3000,
        horizontalPosition: 'center',
        verticalPosition: 'top'
      });
        // Refresh venue data
      this.fetchVenue(venueId);
      
    } catch (error) {
      console.error('Error saving changes:', error);
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.ERROR_SAVING'), this.translate.instant('BUTTON.CLOSE'), {
        duration: 5000,
        horizontalPosition: 'center',
        verticalPosition: 'top'
      });
    } finally {
      this.saving.set(false);
    }
  }
  async cancelChanges() {
    // Handle reservation mode differently
    if (this.mode === 'reservation') {
      if (!this.hasReservationChanges()) return;
      
      const confirmed = await firstValueFrom(this.confirmationDialog.confirm({
        title: this.translate.instant('DIALOG.CANCEL_RESERVATION_TITLE'),
        message: this.translate.instant('DIALOG.CANCEL_RESERVATION_MSG'),
        confirmButtonText: this.translate.instant('DIALOG.YES_CANCEL'),
        cancelButtonText: this.translate.instant('DIALOG.KEEP_EDITING')
      }));

      if (confirmed) {
        console.log('Cancelling reservation changes...');
        this.pendingReservationChanges = [];
        this.hasReservationChanges.set(false);
  this.pendingCountSignal.set(0);
        
        // Reapply original reservations to reset visual state
        this.applyReservationsToSeats();
      }
      return;
    }
    
    // Original venue editing logic
    if (!this.hasChanges()) return;

    const confirmed = await firstValueFrom(this.confirmationDialog.confirm({
      title: this.translate.instant('DIALOG.CANCEL_CHANGES_TITLE'),
      message: this.translate.instant('DIALOG.CANCEL_CHANGES_MSG'),
      confirmButtonText: this.translate.instant('DIALOG.YES_CANCEL'),
      cancelButtonText: this.translate.instant('DIALOG.KEEP_EDITING')
    }));

    if (confirmed) {
      console.log('Cancelling changes...');
      this.hasChanges.set(false);
      this.selectedSector.set(null);
      
      // Revert canvas size
      const v = this.venue();
      if (v) {
        this.baseCanvasWidth.set(v.size?.width ?? 3000);
        this.baseCanvasHeight.set(v.size?.height ?? 1500);
        this.canvasResizeSubject.next();
      }

      // Reload the venue to reset all changes
      const venueId = this.venueId();
      // Prefer full rebuild from the immutable snapshot captured at load time so both array order and orderNumber are restored
      if (this.originalSectorsSnapshot) {
        // Log current state before restore for debugging
        try {
          const before = this.editableSectors().map(s => ({ sectorId: s.sectorId, orderNumber: s.orderNumber }));
          console.log('Editable sectors BEFORE restore:', before);
          try { console.log('Editable sectors BEFORE restore (JSON):', JSON.stringify(before)); } catch(_) { /* ignore */ }
        } catch (e) { /* ignore */ }
        try {
          const snap = (this.originalSectorsSnapshot || []).map(s => ({ sectorId: s.sectorId, orderNumber: s.orderNumber }));
          console.log('Restoring from originalSectorsSnapshot (exact):', snap);
          try { console.log('Restoring snapshot (JSON):', JSON.stringify(snap)); } catch(_) { /* ignore */ }
        } catch (e) { /* ignore */ }

        // Use the exact-preserving restore helper so array order and original orderNumbers are retained
        try {
          this.restoreEditableSectorsToSnapshot();
          if (this.layer) {
            // Ensure groups are rebuilt and visuals updated immediately
            this.renderSectors();
            this.layer.batchDraw();
          } else {
            this.markNeedsFullRender();
          }
        } catch (e) {
          console.error('Error while restoring from snapshot:', e);
          this.markNeedsFullRender();
        }

        // Debug: log current editable sectors after restore
        try {
          const afterLog = this.editableSectors().map(s => ({ sectorId: s.sectorId, orderNumber: s.orderNumber }));
          console.log('Editable sectors AFTER exact restore:', afterLog);
          try { console.log('Editable sectors AFTER exact restore (JSON):', JSON.stringify(afterLog)); } catch(_) { /* ignore */ }
        } catch (e) { /* ignore */ }
        // FORCE: ensure existing Konva groups reflect restored order numbers immediately
        try {
          const after = this.editableSectors();
          after.forEach(s => {
            try {
              // If a group exists, update its text nodes explicitly
              const g = this.sectorGroups.get(s.sectorId ?? -1);
              if (g) {
                const texts = g.find('Text') as Konva.Text[];
                const nameText = texts && texts.length > 0 ? (texts[0] as Konva.Text).text() : null;
                console.log('Post-restore Konva text for sectorId=' + (s.sectorId ?? -1) + ':', nameText);
                // Ensure label content is synchronized with restored sector
                this.updateKonvaForSector(s as EditableSector);
              }
            } catch (ee) { /* per-sector ignore */ }
          });
          if (this.layer) this.layer.batchDraw();
        } catch (e) {
          console.error('Post-restore Konva check failed', e);
        }
      } else {
        // Fallback: restore by original order map or re-fetch
        const origMap = this.originalSectorOrderMap;
        if (origMap && origMap.size > 0) {
          const sectors = this.editableSectors().map(s => ({ ...s }));
          sectors.forEach(sec => {
            if (sec.sectorId != null && origMap.has(sec.sectorId)) {
              sec.orderNumber = origMap.get(sec.sectorId) ?? sec.orderNumber;
            }
          });
          this.editableSectors.set(sectors as EditableSector[]);
          this.selectedSectors.set([]);
          this.selectedSector.set(null);
          try { if (this.layer) { this.renderSectors(); this.layer.batchDraw(); } else { this.markNeedsFullRender(); } } catch (e) { this.markNeedsFullRender(); }
        } else {
          const venueId = this.venueId();
          if (venueId) this.fetchVenue(venueId);
        }
      }

  // Do not immediately re-fetch the venue here; restoring from the local snapshot ensures the UI shows the original orders.
  // If you want a fresh authoritative refresh, reload manually or navigate back to the venue list.
    }
  }  // Navigation
  editSectorSeats() {
    const selectedSectors = this.selectedSectors();
    if (selectedSectors.length === 1) {
      const sector = selectedSectors[0];
      const venueId = this.venueId();
      
      if (venueId && sector.sectorId) {
        this.router.navigate(['/venues', venueId, 'sectors', sector.sectorId, 'seat-edit']);
      }
    }
  }

  goBack() {
    this.navigateBack();
  }

  private navigateBack() {
    // If we're in reservation mode prefer returning to the event detail page
    if (this.mode === 'reservation') {
      // Try multiple strategies to discover the event id
      let evId = this.eventId();
      if (!evId && this.eventData && (this.eventData as Event).eventId) {
        evId = (this.eventData as Event).eventId as number;
      }
      // Check route params (e.g., /events/:eventId/reservations)
      if (!evId) {
        const param = this.route.snapshot.paramMap.get('eventId');
        if (param) {
          const num = Number(param);
          if (!isNaN(num)) evId = num;
        }
      }
      // Check query params fallback (e.g., ?eventId=123)
      if (!evId) {
        const qparam = this.route.snapshot.queryParamMap.get('eventId');
        if (qparam) {
          const qnum = Number(qparam);
          if (!isNaN(qnum)) evId = qnum;
        }
      }

      if (evId) {
        this.router.navigate(['/events', evId]);
        return;
      }
    }

    const venueId = this.venueId();
    if (venueId) {
      this.router.navigate(['/venues', venueId]);
    } else {
      this.router.navigate(['/venues']);
    }
  }

  ngOnDestroy() {
    this.canvasResizeSubject.complete();
    window.removeEventListener('beforeunload', this.handleBeforeUnload);
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    window.removeEventListener('resize', this.resizeHandler);
    
    // Clean up ResizeObserver
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
    }
    
    // Clean up Konva objects
    if (this.stage) {
      this.stage.destroy();
    }
  }

  // Get sector color based on selection and status
  getSectorColor(sector: EditableSector): string {
    // In label mode, don't highlight the sector even if selected
    if (this.editMode() === 'labels') {
      return '#f5f5f5'; // Light grey for all sectors
    }
    
    // Keep selected sector accent color in sector mode
    if (sector && sector.isSelected) return '#2196f3';

    // Unselected sectors: use a slightly darker light grey for better contrast
    return '#f5f5f5';
  }

  getSectorStrokeColor(sector: EditableSector): string {
    // In label mode, don't highlight the sector stroke even if selected
    if (this.editMode() === 'labels') {
      return '#333'; // Normal stroke for all sectors
    }
    
    if (sector.isSelected) return '#1976d2';
    // Removed orange stroke for dragging
    return '#333';
  }

  // Utility: return an rgba color string applying the given alpha to a hex (#rrggbb) or rgb(a) input.
  private withAlpha(color: string, alpha: number): string {
    try {
      if (!color) return `rgba(0,0,0,${alpha})`;
      const c = color.trim();
      // If already an rgba string, replace alpha
      const rgbaMatch = c.match(/rgba?\(([^)]+)\)/i);
      if (rgbaMatch) {
        const parts = rgbaMatch[1].split(',').map(p => p.trim());
        const r = Number(parts[0]);
        const g = Number(parts[1]);
        const b = Number(parts[2]);
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
      }
      // Hex format: #rrggbb
      const hex = c.replace('#', '');
      if (hex.length === 6) {
        const r = parseInt(hex.substring(0, 2), 16);
        const g = parseInt(hex.substring(2, 4), 16);
        const b = parseInt(hex.substring(4, 6), 16);
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
      }
      // fallback: return original color (Konva may accept it) with no alpha change
      return color;
    } catch (e) {
      return color;
    }
  }

  // Accent color used for allocation overlays and other highlights.
  // Keeps the original active/inactive colors while sector background is grey.
  getSectorAccentColor(sector: EditableSector): string {
  // Allocation overlay should be a slightly darker grey than the sector background
  // so it remains visible when sector backgrounds are light grey.
  if (sector.isSelected) return '#1976d2'; // keep a distinct darker blue for selected sectors
  // Make non-selected allocation overlay noticeably darker for better contrast
  return '#9e9e9e'; // sufficiently darker grey than sector background (#f5f5f5)
  }

  // Helper methods for template
  getSelectedSectorNames(): string {
    return this.selectedSectors().map(s => s.name ?? 'Unnamed').join(', ');
  }

  getTotalSelectedSeats(): number {
    return this.selectedSectors().reduce((sum, s) => sum + (s.numberOfSeats ?? 0), 0);
  }

  // Keyboard state
  private readonly ctrlPressed = signal(false);

  private readonly handleKeyDown = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey) {
      this.ctrlPressed.set(true);
    }
  };

  private readonly handleKeyUp = (event: KeyboardEvent) => {
    if (!event.ctrlKey && !event.metaKey) {
      this.ctrlPressed.set(false);
    }
  };

  // Expose ctrlPressed signal as a method for template usage
  isCtrlPressed() {
    return this.ctrlPressed();
  }

  // Debug method to test grid functionality
  toggleGridDebug() {
    console.log('Grid toggle debug - current state:', this.showGrid());
    this.showGrid.set(!this.showGrid());
    console.log('Grid toggle debug - new state:', this.showGrid());
    
    // Force refresh
    if (this.layer) {
      if (this.showGrid()) {
        this.renderGrid();
      } else {
        this.clearGrid();
      }
    }
  }

  private addSelectionIndicators(group: Konva.Group) { console.log("addSelectionIndicators");
    // Find all seat circles in the group
    const seatNodes = group.getChildren(node => node.className === 'Circle') as Konva.Circle[];
    if (!seatNodes || seatNodes.length === 0) return;
console.log("addSelectionIndicators2");
    // Calculate bounding box of all seats
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    seatNodes.forEach(seat => {
      const x = seat.x();
      const y = seat.y();
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    });

    // Add indicator circles at the four corners
    const corners = [
      { x: minX - 5, y: minY - 5 },
      { x: maxX + 5, y: minY - 5 },
      { x: minX - 5, y: maxY + 5 },
      { x: maxX + 5, y: maxY + 5 }
    ];
    corners.forEach(corner => {
      const indicator = new Konva.Circle({
        x: corner.x,
        y: corner.y,
        radius: 4,
        fill: '#2196f3',
        stroke: '#fff',
        strokeWidth: 2,
        listening: false
      });
      group.add(indicator);
    });
  }

  openChangeSectorNameDialog() {
    const selected = this.selectedSectors();
    if (selected.length !== 1) return;
    const sector = selected[0];
    const dialogRef = this.dialog.open(ChangeSectorNameDialogComponent, {
      data: { name: sector.name },
      disableClose: true
    });
    dialogRef.afterClosed().subscribe((result: string | undefined) => {
      if (result && result !== sector.name) {
        // Update the sector name in editableSectors
        this.editableSectors.update(sectors =>
          sectors.map(s =>
            s.sectorId === sector.sectorId ? { ...s, name: result } : s
          )
        );
        this.hasChanges.set(true);
        // Also update selectedSectors signal
        this.selectedSectors.update(sel =>
          sel.map(s =>
            s.sectorId === sector.sectorId ? { ...s, name: result } : s
          )
        );
  // Immediately update Konva visuals for this sector
  const updated = this.editableSectors().find(s => s.sectorId === sector.sectorId);
  if (updated) this.updateKonvaForSector(updated);
      }
    });
  }

  // Inline edit helpers for selection panel
  startInlineEdit(sector: EditableSector) {
    if (!sector) return;
    // Only allow inline edit in edit mode
    if (this.mode !== 'edit') return;
    this.editingSectorId.set(sector.sectorId ?? null);
    this.editingSectorName.set(sector.name ?? '');
    // Focus will be handled by template; mark no change yet
  }

  cancelInlineEdit() {
    this.editingSectorId.set(null);
    this.editingSectorName.set('');
  }

  commitInlineEdit() {
    const sectorId = this.editingSectorId();
    if (sectorId == null) return;
    const newName = (this.editingSectorName() ?? '').trim();
    // Update editableSectors and selectedSectors
    this.editableSectors.update(sectors => sectors.map(s => s.sectorId === sectorId ? { ...s, name: newName } : s));
    this.selectedSectors.update(sel => sel.map(s => s.sectorId === sectorId ? { ...s, name: newName } : s));
    if (this.selectedSector() && this.selectedSector()!.sectorId === sectorId) {
      this.selectedSector.set({ ...(this.selectedSector() as EditableSector), name: newName });
    }
    this.hasChanges.set(true);
    // Update Konva visuals for the sector immediately
    const updated = this.editableSectors().find(s => s.sectorId === sectorId);
    if (updated) this.updateKonvaForSector(updated);
    // Clear inline edit state
    this.editingSectorId.set(null);
    this.editingSectorName.set('');
  }

  // ===== Inline Order Editing Methods =====
  startInlineOrderEdit(sector: EditableSector) {
    if (!sector) return;
    if (this.mode !== 'edit') return;
    this.editingOrderSectorId.set(sector.sectorId ?? null);
    const val = (sector.orderNumber ?? 1);
    this.editingSectorOrder.set(val < 1 ? 1 : val);
  }

  cancelInlineOrderEdit() {
    this.editingOrderSectorId.set(null);
    this.editingSectorOrder.set(1);
  }

  onOrderInput(raw: any) {
    let v = Number(raw);
    if (isNaN(v) || v < 1) v = 1;
  const max = this.getMaxOrder();
    if (v > max) v = max;
    this.editingSectorOrder.set(v);
  }

  commitInlineOrderEdit() {
    const sectorId = this.editingOrderSectorId();
    if (sectorId == null) return;
    const sectors = [...this.editableSectors()];
    if (sectors.length === 0) { this.editingOrderSectorId.set(null); return; }
    // Normalize first: sort by existing orderNumber then reassign sequential
    sectors.sort((a,b) => (a.orderNumber ?? 0) - (b.orderNumber ?? 0));
    sectors.forEach((s,i) => s.orderNumber = i + 1);

    const targetIdx = sectors.findIndex(s => s.sectorId === sectorId);
    if (targetIdx === -1) { this.editingOrderSectorId.set(null); return; }
    const target = sectors[targetIdx];
    let newOrder = this.editingSectorOrder();
    if (newOrder < 1) newOrder = 1;
    const max = sectors.length; // after normalization max is count
    if (newOrder > max) newOrder = max;
    const oldOrder = target.orderNumber ?? (targetIdx + 1);
    if (newOrder === oldOrder) { this.editingOrderSectorId.set(null); return; }

    // Remove target and re-insert at new index (newOrder - 1)
    sectors.splice(targetIdx, 1);
    sectors.splice(newOrder - 1, 0, target);
    // Reassign order numbers sequentially
    sectors.forEach((s,i) => s.orderNumber = i + 1);

    // Commit
    const updated = sectors.map(s => ({ ...s }));
    this.editableSectors.set(updated);
    const selIds = new Set(this.selectedSectors().map(s => s.sectorId));
    this.selectedSectors.set(updated.filter(s => selIds.has(s.sectorId)));
    if (this.selectedSector()) {
      const refreshed = updated.find(s => s.sectorId === (this.selectedSector() as EditableSector).sectorId);
      if (refreshed) this.selectedSector.set(refreshed);
    }
    this.hasChanges.set(true);
    // Immediately update Konva labels for all affected sectors so the order is visible on the map
    try {
      updated.forEach(s => {
        // If a group exists for this sector, update its visuals; otherwise ensure it's rendered
        const groupExists = this.sectorGroups.has(s.sectorId ?? -1);
        if (!groupExists) {
          // Force creation for missing groups
          this.renderSectors();
        } else {
          this.updateKonvaForSector(s as EditableSector);
        }
      });
      // Ensure layer redraw
      if (this.layer) this.layer.batchDraw();
    } catch (e) {
      // Fall back to full render if anything goes wrong
      this.markNeedsFullRender();
      this.renderSectors();
    }

    this.editingOrderSectorId.set(null);
  }

  getMaxOrder(): number {
    // Max valid order is current number of sectors (after normalization this matches highest orderNumber)
    return this.editableSectors().length || 1;
  }

  private ensureSequentialOrders() {
    const sectors = [...this.editableSectors()];
    // Sort by current orderNumber (nulls last)
    sectors.sort((a,b) => {
      const ao = a.orderNumber ?? Number.MAX_SAFE_INTEGER;
      const bo = b.orderNumber ?? Number.MAX_SAFE_INTEGER;
      return ao - bo;
    });
    // Reassign sequentially starting at 1
    let counter = 1;
    const reassigned = sectors.map(s => ({ ...s, orderNumber: counter++ }));
    this.editableSectors.set(reassigned);
  }

  // Rebuild editableSectors from a plain Sector[] snapshot and force a render
  private buildEditableSectorsFromSectors(sectors: Sector[] | null) {
    if (!sectors) return;
    // Build editable sectors and ensure orderNumber is explicitly set (preserve original if available)
    const editableSectors: EditableSector[] = sectors.map((sector, idx) => {
      const defaultPosition = sector.position ?? { x: 100 + (Math.random() * 200), y: 100 + (Math.random() * 200) };
      const orderNum = (sector.orderNumber != null && sector.orderNumber > 0) ? sector.orderNumber : idx + 1;
      return {
        ...sector,
        orderNumber: orderNum,
        isSelected: false,
        isDragging: false,
        rotation: sector.rotation ?? 0,
        position: defaultPosition
      };
    });
    // Normalize to ensure unique sequential numbers in case snapshot had duplicates
    editableSectors.sort((a,b) => (a.orderNumber ?? Number.MAX_SAFE_INTEGER) - (b.orderNumber ?? Number.MAX_SAFE_INTEGER));
    editableSectors.forEach((s,i) => s.orderNumber = i + 1);
    this.editableSectors.set(editableSectors as EditableSector[]);
    this.selectedSectors.set([]);
    this.selectedSector.set(null);
    this.markNeedsFullRender();
  }

  // Restore editable sectors exactly as in the original snapshot: same array order and same orderNumber values
  private restoreEditableSectorsToSnapshot() {
    if (!this.originalSectorsSnapshot) return;
    const snapshot = this.originalSectorsSnapshot;
    // Build editable sectors preserving the snapshot array order
    const editable: EditableSector[] = snapshot.map((s) => {
      const defaultPosition = s.position ?? { x: 100 + (Math.random() * 200), y: 100 + (Math.random() * 200) };
      return {
        ...s,
        orderNumber: s.orderNumber ?? 1,
        isSelected: false,
        isDragging: false,
        rotation: s.rotation ?? 0,
        position: defaultPosition
      } as EditableSector;
    });
    // Ensure unique sequential orderNumbers if snapshot had duplicates: preserve original values otherwise
    const seen = new Set<number>();
    let nextSeq = 1;
    editable.forEach(s => {
      const on = s.orderNumber ?? nextSeq;
      if (on && !seen.has(on)) {
        seen.add(on);
      } else {
        // assign next available sequential
        while (seen.has(nextSeq)) nextSeq++;
        s.orderNumber = nextSeq++;
      }
    });
    this.editableSectors.set(editable);
    this.selectedSectors.set([]);
    this.selectedSector.set(null);
    this.markNeedsFullRender();
  }

  private recountSectorOrders() {
    const sectors = [...this.editableSectors()];
    if (sectors.length === 0) return;
    sectors.sort((a,b) => (a.orderNumber ?? Number.MAX_SAFE_INTEGER) - (b.orderNumber ?? Number.MAX_SAFE_INTEGER));
    sectors.forEach((s,i) => s.orderNumber = i + 1);
    this.editableSectors.set(sectors);
    // Update selections to point to updated objects
    const selIds = new Set(this.selectedSectors().map(s => s.sectorId));
    if (selIds.size > 0) {
      this.selectedSectors.set(sectors.filter(s => selIds.has(s.sectorId)));
    }
    if (this.selectedSector()) {
      const refreshed = sectors.find(s => s.sectorId === (this.selectedSector() as EditableSector).sectorId);
      if (refreshed) this.selectedSector.set(refreshed); else this.selectedSector.set(null);
    }
    // IMPORTANT: ensure updated order numbers are reflected in canvas labels
    try {
      sectors.forEach(s => this.updateKonvaForSector(s));
      this.layer?.batchDraw();
    } catch (e) {
      // If incremental update fails, request full render fallback
      this.markNeedsFullRender();
    }
  }

  zoomIn() {
    if (this.zoomLevel() < this.maxZoom) {
      const oldZoom = this.zoomLevel();
      this.zoomLevel.update(level => level + this.zoomIncrement);
      const newZoom = this.zoomLevel();
      console.log(`Zoom increased: ${oldZoom.toFixed(3)} → ${newZoom.toFixed(3)} (increment: ${this.zoomIncrement})`);
      this.applyZoom();
    }
  }
  
  zoomOut() {
    if (this.zoomLevel() > this.minZoom) {
      const oldZoom = this.zoomLevel();
      this.zoomLevel.update(level => level - this.zoomIncrement);
      const newZoom = this.zoomLevel();
      console.log(`Zoom decreased: ${oldZoom.toFixed(3)} → ${newZoom.toFixed(3)} (decrement: ${this.zoomIncrement})`);
      this.applyZoom();
    }
  }
  
  private zoomInputDebounceTimer: any = null;
  private lastZoomInputValue: string = '';

  setZoomFromInput(value: string) {
    this.lastZoomInputValue = value;
    if (this.zoomInputDebounceTimer) {
      clearTimeout(this.zoomInputDebounceTimer);
    }
    this.zoomInputDebounceTimer = setTimeout(() => {
      const numValue = parseFloat(this.lastZoomInputValue);
      if (isNaN(numValue)) return;

      // Convert percentage to decimal (e.g., 100 -> 1.0)
      let newZoom = numValue / 100;

      // Clamp to min/max values
      newZoom = Math.max(this.minZoom, Math.min(this.maxZoom, newZoom));

      this.zoomLevel.set(newZoom);
      this.applyZoom();
    }, 1000); // 1000ms debounce
  }

  public updateCanvasDimensions(width: number | null, height: number | null): void {
    const w = width ? Number(width) : null;
    const h = height ? Number(height) : null;
    
    let changed = false;
    if (w && w !== this.baseCanvasWidth()) {
      this.baseCanvasWidth.set(w);
      changed = true;
    }
    if (h && h !== this.baseCanvasHeight()) {
      this.baseCanvasHeight.set(h);
      changed = true;
    }
    
    if (changed) {
      this.hasChanges.set(true);
      this.canvasResizeSubject.next();
    }
  }

  public toggleSeats(): void {
    this.showSeats.update(v => !v);
    this.updateSeatsVisibility();
  }

  public toggleOrders(): void {
    this.showOrders.update(v => !v);
    this.forceReRender();
  }

  public toggleEditMode(): void {
    const newMode = this.editMode() === 'sectors' ? 'labels' : 'sectors';
    this.editMode.set(newMode);
    // Clear selection when switching modes
    this.deselectAll();
    // Force re-render to update drag/rotation handlers
    this.needsFullRender = true;
    this.renderSectors();
  }

  public onEditModeChange(mode: 'sectors' | 'labels'): void {
    if (this.editMode() === mode) return;
    this.editMode.set(mode);
    // Clear selection when switching modes
    this.deselectAll();
    // Force re-render to update drag/rotation handlers
    this.needsFullRender = true;
    this.renderSectors();
  }

  private applyZoom(): void {
    if (!this.stage || !this.canvasContainer) return;

    const currentZoom = this.zoomLevel();
    
    // Update both the visual scale (Konva) and physical canvas size
    this.stage.scale({ x: currentZoom, y: currentZoom });
    
    // Calculate new canvas dimensions
    const newWidth = this.baseCanvasWidth() * currentZoom;
    const newHeight = this.baseCanvasHeight() * currentZoom;
    
    // Update canvas dimensions
    this.canvasWidth = newWidth;
    this.canvasHeight = newHeight;
    
    // Update the stage size
    this.stage.width(newWidth);
    this.stage.height(newHeight);
    
    // Update the canvas container size
    const canvasElement = this.canvasContainer.nativeElement;
    canvasElement.style.width = `${newWidth}px`;
    canvasElement.style.height = `${newHeight}px`;
    
    // Update background rectangle size if it exists
    if (this.layer) {
      const background = this.layer.findOne('.canvas-background') as Konva.Rect;
      if (background) {
        background.width(newWidth);
        background.height(newHeight);
      }
    }
    
    // Re-render grid if it's enabled - this will now properly cover the canvas at any zoom level
    if (this.showGrid()) {
      this.renderGrid();
    }
    
    // Update seat visibility
    this.updateSeatsVisibility();
    
    // Update seat tooltip handlers
    this.updateSeatTooltipHandlers();
    
    // Hide tooltip when zooming to avoid incorrect positioning
    if (this.seatTooltip) {
      this.seatTooltip.visible(false);
    }
    
    this.stage.batchDraw();
    
    console.log('Zoom applied:', currentZoom, 'New canvas size:', newWidth, 'x', newHeight);
  }

  // Expose zoom properties for template access
  get minZoomValue() { return this.minZoom; }
  get maxZoomValue() { return this.maxZoom; }
  
  // Expose zoomLevel signal for template access
  getCurrentZoom() { return this.zoomLevel(); }

  // Public wrappers so template buttons can call save/cancel for both edit and reservation modes
  public async saveReservationChangesPublic(): Promise<void> {
    if (this.mode === 'reservation') {
      await this.saveReservationChanges();
      return;
    }
    if (this.mode === 'print-map') {
      await this.savePrintMapChanges();
      return;
    }
    await this.saveChanges();
  }

  public cancelReservationChangesPublic(): void {
    if (this.mode === 'reservation') {
      // Delegate cancellation to the parent so it can clear authoritative pending updates
      this.reservationCancel.emit();
      return;
    }
    if (this.mode === 'print-map') {
      this.cancelPrintMapChanges();
      return;
    }
    this.cancelChanges();
  }
  
  public async savePrintMapChanges(): Promise<void> {
    const changes = Array.from(this.participantLabelChanges.entries());
    if (changes.length === 0) return;
    
    // We expect eventData to be provided in print-map mode
    const eventId = this.eventData?.eventId;
    if (!eventId) {
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.NO_EVENT_CONTEXT'), this.translate.instant('BUTTON.CLOSE'), { duration: 3000 });
      return;
    }

    try {
      this.saving.set(true);
      const updatePromises = changes.map(([pid, pos]) => {
        // Find the participant to get the rest of the required input payload
        const p = this.participants().find(x => x.participantId === pid) || 
                  this.participantData.find(x => x.participantId === pid);
        if (!p) return Promise.resolve();

        const input: any = {
          name: p.name,
          address: p.address,
          seatColor: p.seatColor,
          childrenTicketCount: p.childrenTicketCount,
          guardianTicketCount: p.guardianTicketCount,
          labelX: pos.labelX,
          labelY: pos.labelY,
          labelRotation: pos.labelRotation
        };
        // Use venueApi (which is ProEventIQService)
        return firstValueFrom(this.venueApi.eventsEventIdParticipantsParticipantIdPut(eventId, pid, input));
      });

      await Promise.all(updatePromises);

      // Refresh participants from backend so subsequent renders use persisted rotation/position values.
      try {
        const refreshedParticipants = await firstValueFrom(this.venueApi.eventsEventIdParticipantsGet(eventId));
        if (refreshedParticipants) {
          this.participants.set(refreshedParticipants);
          this.participantData = refreshedParticipants;
        }
      } catch (refreshError) {
        // If refresh fails, keep local data and continue with success flow.
      }

      this.renderPrintMapParticipantGroups();
      
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.CHANGES_SAVED'), this.translate.instant('BUTTON.CLOSE'), { duration: 3000, horizontalPosition: 'center', verticalPosition: 'top' });
      this.participantLabelChanges.clear();
      this.hasParticipantLabelChanges.set(false);
    } catch (e) {
      console.error('Failed to save participant label positions', e);
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.ERROR_SAVING'), this.translate.instant('BUTTON.CLOSE'), { duration: 4000, horizontalPosition: 'center', verticalPosition: 'top' });
    } finally {
      this.saving.set(false);
    }
  }

  public async cancelPrintMapChanges(): Promise<void> {
    if (!this.hasParticipantLabelChanges()) return;
    const confirmed = await firstValueFrom(this.confirmationDialog.confirm({
      title: this.translate.instant('DIALOG.CANCEL_CHANGES_TITLE'),
      message: this.translate.instant('DIALOG.CANCEL_LABELS_MSG'),
      confirmButtonText: this.translate.instant('DIALOG.YES_CANCEL'),
      cancelButtonText: this.translate.instant('DIALOG.KEEP_EDITING')
    }));

    if (confirmed) {
      this.participantLabelChanges.clear();
      this.hasParticipantLabelChanges.set(false);
      this.renderPrintMapParticipantGroups(); // redraw map at original positions
    }
  }
  /**
   * Parse JSON from the textarea and call backend /venues/import.
   * On success, refreshes the current venue and clears the textarea.
   */
  public async onImportVenueJson(): Promise<void> {
    if (!this.importJsonText || this.mode !== 'edit') {
      return;
    }

    let parsed: any;
    try {
      parsed = JSON.parse(this.importJsonText);
    } catch (e) {
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.INVALID_JSON'), this.translate.instant('BUTTON.CLOSE'), { duration: 4000 });
      return;
    }

    if (!parsed || typeof parsed !== 'object' || !parsed.venueId) {
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.MISSING_VENUE_ID'), this.translate.instant('BUTTON.CLOSE'), { duration: 4000 });
      return;
    }

    try {
      this.saving.set(true);
      const imported = await firstValueFrom(this.venueApi.importVenue(parsed));
      // Reload local state from imported venue
      this.venue.set(imported);
      this.originalSectorsSnapshot = imported.sectors ?? null;
      // Rebuild editable sectors from the new snapshot and trigger a full render
      this.buildEditableSectorsFromSectors(this.originalSectorsSnapshot);
      this.hasChanges.set(false);
      this.importJsonText = '';
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.LAYOUT_IMPORTED'), this.translate.instant('BUTTON.CLOSE'), { duration: 3000 });
    } catch (err) {
      console.error('Error importing venue layout', err);
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.ERROR_IMPORTING_LAYOUT'), this.translate.instant('BUTTON.CLOSE'), { duration: 4000 });
    } finally {
      this.saving.set(false);
    }
  }
  // UI event wrappers used from template to guard interactions in preview mode
  onParticipantClick(p: Participant) {
    if (this.mode !== 'reservation') return;
    this.selectParticipant(p);
  }

  onParticipantKey(p: Participant, event: any) {
    if (this.mode !== 'reservation') return;
    // Prevent default space scroll if available
    try { (event as any)?.preventDefault?.(); } catch (e) { /* ignore */ }
    this.selectParticipant(p);
  }

  onBlockedClick() {
    if (this.mode !== 'reservation') return;
    const current = this.selectedParticipantId();
    this.selectedParticipantId.set(current === this.BLOCKED_PARTICIPANT_ID ? null : this.BLOCKED_PARTICIPANT_ID);
    
    // Disable highlight if it was active, as blocked seats are excluded from highlight mode
    if (this.highlightedParticipantId !== null) {
      this.highlightedParticipantId = null;
      this.updateAllSeatsAppearance();
    }
  }

  isBlockedSelected(): boolean {
    return this.selectedParticipantId() === this.BLOCKED_PARTICIPANT_ID;
  }

  private getCurrentVenueIdForClipboard(): number | null {
    const currentVenue = this.venue();
    if (currentVenue?.venueId != null) return currentVenue.venueId;
    if (this.venueData?.venueId != null) return this.venueData.venueId;
    return null;
  }

  private readBlockedSeatsClipboard(): { venueId: number; seatIds: number[] } | null {
    try {
      const raw = localStorage.getItem(this.blockedSeatsClipboardStorageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const venueId = Number(parsed?.venueId);
      const seatIdsRaw = Array.isArray(parsed?.seatIds) ? parsed.seatIds : [];
      const seatIds = seatIdsRaw
        .map((id: unknown) => Number(id))
        .filter((id: number) => Number.isFinite(id) && id > 0);

      if (!Number.isFinite(venueId) || venueId <= 0 || seatIds.length === 0) return null;
      return { venueId, seatIds };
    } catch {
      return null;
    }
  }

  private getEffectiveParticipantIdForSeat(seat: Konva.Circle): number | null {
    const seatId = seat.getAttr('seatId') as number | undefined;
    if (seatId != null) {
      const pending = this.pendingReservationMap.get(seatId);
      if (pending && Object.prototype.hasOwnProperty.call(pending, 'participantId')) {
        return (pending.participantId ?? null) as number | null;
      }
    }

    const current = seat.getAttr('participantId') as number | null | undefined;
    return current ?? null;
  }

  private getBlockedSeatIdsFromCurrentMap(): number[] {
    const blockedSeatIds: number[] = [];
    this.sectorSeats.forEach(seats => {
      seats.forEach(seat => {
        const seatId = seat.getAttr('seatId') as number | undefined;
        if (!seatId) return;
        const effectivePid = this.getEffectiveParticipantIdForSeat(seat);
        if (effectivePid === this.BLOCKED_PARTICIPANT_ID) {
          blockedSeatIds.push(seatId);
        }
      });
    });

    return Array.from(new Set(blockedSeatIds)).sort((a, b) => a - b);
  }

  canPasteBlockedSeats(): boolean {
    if (this.mode !== 'reservation') return false;
    const venueId = this.getCurrentVenueIdForClipboard();
    if (!venueId) return false;
    const clipboard = this.readBlockedSeatsClipboard();
    if (!clipboard) return false;
    return clipboard.venueId === venueId && clipboard.seatIds.length > 0;
  }

  copyBlockedSeats(): void {
    if (this.mode !== 'reservation') return;

    const venueId = this.getCurrentVenueIdForClipboard();
    if (!venueId) {
      this.snackBar.open(this.translate.instant('MESSAGES.BLOCKED_COPY_NO_VENUE'), this.translate.instant('BUTTON.CLOSE'), {
        duration: 2500,
        horizontalPosition: 'center',
        verticalPosition: 'top'
      });
      return;
    }

    const blockedSeatIds = this.getBlockedSeatIdsFromCurrentMap();
    if (blockedSeatIds.length === 0) {
      this.snackBar.open(this.translate.instant('MESSAGES.BLOCKED_NONE_TO_COPY'), this.translate.instant('BUTTON.CLOSE'), {
        duration: 2000,
        horizontalPosition: 'center',
        verticalPosition: 'top'
      });
      return;
    }

    try {
      const payload = {
        venueId,
        seatIds: blockedSeatIds,
        copiedAt: Date.now()
      };
      localStorage.setItem(this.blockedSeatsClipboardStorageKey, JSON.stringify(payload));
      this.snackBar.open(this.translate.instant('MESSAGES.BLOCKED_COPIED', { count: blockedSeatIds.length }), this.translate.instant('BUTTON.CLOSE'), {
        duration: 2500,
        horizontalPosition: 'center',
        verticalPosition: 'top'
      });
    } catch {
      this.snackBar.open(this.translate.instant('MESSAGES.BLOCKED_COPY_FAILED'), this.translate.instant('BUTTON.CLOSE'), {
        duration: 2500,
        horizontalPosition: 'center',
        verticalPosition: 'top'
      });
    }
  }

  pasteBlockedSeats(): void {
    if (this.mode !== 'reservation') return;

    const eventId = this.eventData?.eventId ?? this.eventId();
    if (!eventId) {
      this.snackBar.open(this.translate.instant('VENUES.MAP.SNACKBAR.NO_EVENT_CONTEXT'), this.translate.instant('BUTTON.CLOSE'), {
        duration: 2500,
        horizontalPosition: 'center',
        verticalPosition: 'top'
      });
      return;
    }

    const venueId = this.getCurrentVenueIdForClipboard();
    const clipboard = this.readBlockedSeatsClipboard();
    if (!venueId || !clipboard) {
      this.snackBar.open(this.translate.instant('MESSAGES.BLOCKED_NO_COPY'), this.translate.instant('BUTTON.CLOSE'), {
        duration: 2200,
        horizontalPosition: 'center',
        verticalPosition: 'top'
      });
      return;
    }

    if (clipboard.venueId !== venueId) {
      this.snackBar.open(this.translate.instant('MESSAGES.BLOCKED_OTHER_VENUE'), this.translate.instant('BUTTON.CLOSE'), {
        duration: 2800,
        horizontalPosition: 'center',
        verticalPosition: 'top'
      });
      return;
    }

    const seatsById = new Map<number, Konva.Circle>();
    this.sectorSeats.forEach(seats => {
      seats.forEach(seat => {
        const seatId = seat.getAttr('seatId') as number | undefined;
        if (!seatId) return;
        seatsById.set(seatId, seat);
      });
    });

    let changedCount = 0;
    let missingCount = 0;

    for (const seatId of clipboard.seatIds) {
      const seat = seatsById.get(seatId);
      if (!seat) {
        missingCount++;
        continue;
      }

      const currentPid = this.getEffectiveParticipantIdForSeat(seat);
      if (currentPid === this.BLOCKED_PARTICIPANT_ID) {
        continue;
      }

      seat.setAttr('participantId', this.BLOCKED_PARTICIPANT_ID);
      this.updateSeatAppearance(seat, this.BLOCKED_PARTICIPANT_ID);

      const originalPid = seat.getAttr('originalParticipantId') as number | null | undefined;
      let reservationId: number | undefined;
      if (originalPid) reservationId = this.findReservationIdForParticipantSeat(originalPid, seatId);
      if (!reservationId && currentPid) reservationId = this.findReservationIdForParticipantSeat(currentPid, seatId);
      if (!reservationId) reservationId = this.findReservationIdForSeat(seatId);

      this.addPendingReservationChange({
        id: reservationId,
        eventId,
        participantId: this.BLOCKED_PARTICIPANT_ID,
        seatId,
        oldParticipantId: originalPid ?? currentPid ?? undefined
      }, { skipRefresh: true });

      changedCount++;
    }

    if (changedCount > 0) {
      this.refreshSectorAllocationLabels();
      this.layer?.batchDraw();
      this.hasReservationChanges.set(true);
      this.pendingCountSignal.set(this.pendingReservationChanges.length);
      try { this.createAllocationOverlays(); } catch { /* ignore */ }

      const missingSuffix = missingCount > 0 ? this.translate.instant('MESSAGES.BLOCKED_PASTE_MISSING', { count: missingCount }) : '';
      this.snackBar.open(this.translate.instant('MESSAGES.BLOCKED_PASTED', { count: changedCount, suffix: missingSuffix }), this.translate.instant('BUTTON.CLOSE'), {
        duration: 3200,
        horizontalPosition: 'center',
        verticalPosition: 'top'
      });
      return;
    }

    if (missingCount > 0) {
      this.snackBar.open(this.translate.instant('MESSAGES.BLOCKED_NOT_IN_MAP'), this.translate.instant('BUTTON.CLOSE'), {
        duration: 2500,
        horizontalPosition: 'center',
        verticalPosition: 'top'
      });
      return;
    }

    this.snackBar.open(this.translate.instant('MESSAGES.BLOCKED_ALREADY'), this.translate.instant('BUTTON.CLOSE'), {
      duration: 2200,
      horizontalPosition: 'center',
      verticalPosition: 'top'
    });
  }
}
