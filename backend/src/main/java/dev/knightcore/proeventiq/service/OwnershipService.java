package dev.knightcore.proeventiq.service;

import dev.knightcore.proeventiq.entity.EventEntity;
import dev.knightcore.proeventiq.repository.EventRepository;
import dev.knightcore.proeventiq.repository.SectorRepository;
import dev.knightcore.proeventiq.repository.ShowRepository;
import dev.knightcore.proeventiq.repository.VenueRepository;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.Optional;

/**
 * Centralized check that the currently authenticated user owns a given resource.
 */
@Service
public class OwnershipService {

    private final KeycloakUserService keycloakUserService;
    private final EventRepository eventRepository;
    private final VenueRepository venueRepository;
    private final ShowRepository showRepository;
    private final SectorRepository sectorRepository;

    public OwnershipService(KeycloakUserService keycloakUserService,
                            EventRepository eventRepository,
                            VenueRepository venueRepository,
                            ShowRepository showRepository,
                            SectorRepository sectorRepository) {
        this.keycloakUserService = keycloakUserService;
        this.eventRepository = eventRepository;
        this.venueRepository = venueRepository;
        this.showRepository = showRepository;
        this.sectorRepository = sectorRepository;
    }

    private boolean isCurrentUser(String owner) {
        return owner != null && keycloakUserService.getCurrentUsername().map(owner::equals).orElse(false);
    }

    @Transactional(readOnly = true)
    public Optional<EventEntity> findOwnedEvent(Long eventId) {
        if (eventId == null) {
            return Optional.empty();
        }
        return eventRepository.findById(eventId).filter(e -> isCurrentUser(e.getUserName()));
    }

    @Transactional(readOnly = true)
    public boolean ownsEvent(Long eventId) {
        return findOwnedEvent(eventId).isPresent();
    }

    @Transactional(readOnly = true)
    public boolean ownsVenue(Long venueId) {
        return venueId != null && venueRepository.findById(venueId).filter(v -> isCurrentUser(v.getUserName())).isPresent();
    }

    @Transactional(readOnly = true)
    public boolean ownsShow(Long showId) {
        return showId != null && showRepository.findById(showId).filter(s -> isCurrentUser(s.getUserName())).isPresent();
    }

    @Transactional(readOnly = true)
    public boolean ownsSector(Long sectorId) {
        return sectorId != null && sectorRepository.findById(sectorId)
                .filter(s -> s.getVenue() != null && isCurrentUser(s.getVenue().getUserName()))
                .isPresent();
    }

    /**
     * True when the sector exists, belongs to the given venue and that venue is owned by the current user.
     */
    @Transactional(readOnly = true)
    public boolean ownsSector(Long venueId, Long sectorId) {
        if (venueId == null || sectorId == null) {
            return false;
        }
        return sectorRepository.findById(sectorId)
                .filter(s -> s.getVenue() != null
                        && venueId.equals(s.getVenue().getVenueId())
                        && isCurrentUser(s.getVenue().getUserName()))
                .isPresent();
    }
}
