export class BlueNoiseSamples {

	constructor( size ) {

		this.count = 0;
		this.size = - 1;
		this.sigma = - 1;
		this.radius = - 1;
		this.lookupTable = null;
		this.score = null;
		this.binaryPattern = null;
		this.rowMinVoidScore = null;
		this.rowMinVoidIndex = null;
		this.rowMaxClusterScore = null;
		this.rowMaxClusterIndex = null;
		this.rowVoidDirty = null;
		this.rowClusterDirty = null;

		this.resize( size );
		this.setSigma( 1.5 );

	}

	findVoid() {

		const {
			size,
			score,
			binaryPattern,
			rowVoidDirty,
			rowMinVoidScore,
			rowMinVoidIndex,
		} = this;

		// Reuse per-row minimum void scores, rescanning only rows whose cached minimum
		// may have been invalidated since the previous query.
		let currValue = Infinity;
		let currIndex = - 1;
		for ( let sy = 0; sy < size; sy ++ ) {

			if ( rowVoidDirty[ sy ] !== 0 ) {

				const rowStart = sy * size;
				const rowEnd = rowStart + size;
				let rowValue = Infinity;
				let rowIndex = - 1;
				for ( let i = rowStart; i < rowEnd; i ++ ) {

					if ( binaryPattern[ i ] !== 0 ) {

						continue;

					}

					const pScore = score[ i ];
					if ( pScore < rowValue ) {

						rowValue = pScore;
						rowIndex = i;

					}

				}

				rowMinVoidScore[ sy ] = rowValue;
				rowMinVoidIndex[ sy ] = rowIndex;
				rowVoidDirty[ sy ] = 0;

			}

			const rowValue = rowMinVoidScore[ sy ];
			if ( rowValue < currValue ) {

				currValue = rowValue;
				currIndex = rowMinVoidIndex[ sy ];

			}

		}

		return currIndex;

	}

	findCluster() {

		const {
			size,
			score,
			binaryPattern,
			rowClusterDirty,
			rowMaxClusterScore,
			rowMaxClusterIndex,
		} = this;

		// Reuse per-row maximum cluster scores, rescanning only rows whose cached maximum
		// may have been invalidated since the previous query.
		let currValue = - Infinity;
		let currIndex = - 1;
		for ( let sy = 0; sy < size; sy ++ ) {

			if ( rowClusterDirty[ sy ] !== 0 ) {

				const rowStart = sy * size;
				const rowEnd = rowStart + size;
				let rowValue = - Infinity;
				let rowIndex = - 1;
				for ( let i = rowStart; i < rowEnd; i ++ ) {

					if ( binaryPattern[ i ] !== 1 ) {

						continue;

					}

					const pScore = score[ i ];
					if ( pScore > rowValue ) {

						rowValue = pScore;
						rowIndex = i;

					}

				}

				rowMaxClusterScore[ sy ] = rowValue;
				rowMaxClusterIndex[ sy ] = rowIndex;
				rowClusterDirty[ sy ] = 0;

			}

			const rowValue = rowMaxClusterScore[ sy ];
			if ( rowValue > currValue ) {

				currValue = rowValue;
				currIndex = rowMaxClusterIndex[ sy ];

			}

		}

		return currIndex;

	}

	setSigma( sigma ) {

		if ( sigma === this.sigma ) {

			return;

		}

		// generate a radius in which the score will be updated under the
		// assumption that e^-10 is insignificant enough to be the border at
		// which we drop off.
		const radius = ~ ~ ( Math.sqrt( 10 * 2 * ( sigma ** 2 ) ) + 1 );
		const lookupWidth = 2 * radius + 1;
		const lookupTable = new Float32Array( lookupWidth * lookupWidth );
		const sigma2 = sigma * sigma;
		for ( let x = - radius; x <= radius; x ++ ) {

			for ( let y = - radius; y <= radius; y ++ ) {

				const index = ( radius + y ) * lookupWidth + x + radius;
				const dist2 = x * x + y * y;
				lookupTable[ index ] = Math.E ** ( - dist2 / ( 2 * sigma2 ) );

			}

		}

		this.lookupTable = lookupTable;
		this.sigma = sigma;
		this.radius = radius;

	}

	resize( size ) {

		if ( this.size !== size ) {

			this.size = size;
			this.score = new Float32Array( size * size );
			this.binaryPattern = new Uint8Array( size * size );
			this.rowMinVoidScore = new Float32Array( size );
			this.rowMinVoidIndex = new Int32Array( size );
			this.rowMaxClusterScore = new Float32Array( size );
			this.rowMaxClusterIndex = new Int32Array( size );
			this.rowVoidDirty = new Uint8Array( size );
			this.rowClusterDirty = new Uint8Array( size );
			this.rowVoidDirty.fill( 1 );
			this.rowClusterDirty.fill( 1 );

		}


	}

	invert() {

		const { binaryPattern, score, size } = this;

		score.fill( 0 );
		this.rowVoidDirty.fill( 1 );
		this.rowClusterDirty.fill( 1 );

		for ( let i = 0, l = binaryPattern.length; i < l; i ++ ) {

			if ( binaryPattern[ i ] === 0 ) {

				const y = ~ ~ ( i / size );
				const x = i - y * size;
				this.updateScore( x, y, 1 );
				binaryPattern[ i ] = 1;

			} else {

				binaryPattern[ i ] = 0;

			}

		}

	}

	updateScore( x, y, multiplier ) {

		const {
			size,
			score,
			lookupTable,
			radius,
			rowVoidDirty,
			rowClusterDirty,
			rowMinVoidIndex,
			rowMaxClusterIndex,
		} = this;

		const lookupWidth = 2 * radius + 1;

		// When the filter fits within the grid, every (px, py) maps to a distinct wrapped cell.
		// Traverse row-major and split X into up to two contiguous wrapped segments so lookupTable
		// reads and score writes are sequential with no per-cell modulo.
		if ( lookupWidth <= size ) {

			let startX = x - radius;
			let split = lookupWidth;
			if ( startX < 0 ) {

				split = - startX;
				startX += size;

			} else if ( startX + lookupWidth > size ) {

				split = size - startX;

			}

			const wrapLength = lookupWidth - split;
			const seg1End = startX + split;
			const hasNonNegativeLut = Number.isFinite( this.sigma ) && this.sigma !== 0;

			let sy = y - radius;
			if ( sy < 0 ) {

				sy += size;

			}

			for ( let ly = 0; ly < lookupWidth; ly ++ ) {

				const scoreRow = sy * size;
				const lookupRow = ly * lookupWidth;
				const scoreOffset = scoreRow + startX;

				for ( let lx = 0; lx < split; lx ++ ) {

					score[ scoreOffset + lx ] += multiplier * lookupTable[ lookupRow + lx ];

				}

				if ( wrapLength > 0 ) {

					const lookupWrapOffset = lookupRow + split;
					for ( let lx = 0; lx < wrapLength; lx ++ ) {

						score[ scoreRow + lx ] += multiplier * lookupTable[ lookupWrapOffset + lx ];

					}

				}

				// Lookup entries are non-negative for finite non-zero sigma: positive updates
				// cannot lower any score (so an untouched row minimum stays valid), and negative
				// updates cannot raise any score (so an untouched row maximum stays valid).
				if ( hasNonNegativeLut && multiplier > 0 ) {

					rowClusterDirty[ sy ] = 1;
					if ( rowVoidDirty[ sy ] === 0 ) {

						const cachedIndex = rowMinVoidIndex[ sy ];
						if ( cachedIndex >= 0 ) {

							const rx = cachedIndex - scoreRow;
							if ( ( rx >= startX && rx < seg1End ) || rx < wrapLength ) {

								rowVoidDirty[ sy ] = 1;

							}

						}

					}

				} else if ( hasNonNegativeLut && multiplier < 0 ) {

					rowVoidDirty[ sy ] = 1;
					if ( rowClusterDirty[ sy ] === 0 ) {

						const cachedIndex = rowMaxClusterIndex[ sy ];
						if ( cachedIndex >= 0 ) {

							const rx = cachedIndex - scoreRow;
							if ( ( rx >= startX && rx < seg1End ) || rx < wrapLength ) {

								rowClusterDirty[ sy ] = 1;

							}

						}

					}

				} else if ( multiplier !== 0 || ! hasNonNegativeLut ) {

					rowVoidDirty[ sy ] = 1;
					rowClusterDirty[ sy ] = 1;

				}

				sy ++;
				if ( sy === size ) {

					sy = 0;

				}

			}

			return;

		}

		// Fallback when the filter is wider than the grid: preserve column-major order and use
		// Euclidean modulo so radius >= size never produces negative indices.
		rowVoidDirty.fill( 1 );
		rowClusterDirty.fill( 1 );
		for ( let px = - radius; px <= radius; px ++ ) {

			let sx = ( x + px ) % size;
			if ( sx < 0 ) {

				sx += size;

			}

			for ( let py = - radius; py <= radius; py ++ ) {

				const lookupIndex = ( radius + py ) * lookupWidth + px + radius;
				const value = lookupTable[ lookupIndex ];

				let sy = ( y + py ) % size;
				if ( sy < 0 ) {

					sy += size;

				}

				const sindex = sy * size + sx;
				score[ sindex ] += multiplier * value;

			}

		}

	}

	addPointIndex( index ) {

		this.binaryPattern[ index ] = 1;

		const size = this.size;
		const y = ~ ~ ( index / size );
		const x = index - y * size;
		this.rowVoidDirty[ y ] = 1;
		this.rowClusterDirty[ y ] = 1;
		this.updateScore( x, y, 1 );
		this.count ++;

	}

	removePointIndex( index ) {

		this.binaryPattern[ index ] = 0;

		const size = this.size;
		const y = ~ ~ ( index / size );
		const x = index - y * size;
		this.rowVoidDirty[ y ] = 1;
		this.rowClusterDirty[ y ] = 1;
		this.updateScore( x, y, - 1 );
		this.count --;

	}

	copy( source ) {

		this.resize( source.size );
		this.score.set( source.score );
		this.binaryPattern.set( source.binaryPattern );
		this.setSigma( source.sigma );
		this.count = source.count;
		this.rowVoidDirty.fill( 1 );
		this.rowClusterDirty.fill( 1 );

	}

}
