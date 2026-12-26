package dev.kaiwen.bikes.dto.request;

import com.fasterxml.jackson.annotation.JsonProperty;
import jakarta.validation.Valid;
import jakarta.validation.constraints.DecimalMax;
import jakarta.validation.constraints.DecimalMin;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.PositiveOrZero;

public record ChatRequestDTO(@NotBlank String message, String chatId, @Valid LocationDTO location) {

    public record CancelRequest(@NotBlank String chatId) {}

    public record LocationDTO(
            @NotNull @DecimalMin("-90.0") @DecimalMax("90.0") Double lat,
            @NotNull @DecimalMin("-180.0") @DecimalMax("180.0") Double lng,
            @JsonProperty("accuracy_m") @PositiveOrZero Double accuracyM) {}
}
